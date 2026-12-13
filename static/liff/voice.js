// ── State ─────────────────────────────────────────────────────────────────
const STATE = { IDLE: 'idle', RECORDING: 'recording', SPEAKING: 'speaking' };
let currentState = STATE.IDLE;
let ws = null;
let handsfreeEnabled = false;
// 免持 VAD 靈敏度：null = 預設，'low' = 吵雜環境（降低誤觸發）
let vadSensitivity = null;
let audioStreamer = null;
let audioPlayer = null;
let userId = null;
let userLat = null;
let userLng = null;
let currentAiBubble = null;
let currentUserBubble = null;
let aiTextAccum = [];
let connectAttempt = 0;
// 切換 PTT/免持需要重連（VAD 設定在連線時決定）
let modeSwitching = false;

// ── DOM refs ───────────────────────────────────────────────────────────────
const micBtn = document.getElementById('mic-btn');
const statusText = document.getElementById('status-text');
const chat = document.getElementById('chat');
const emptyHint = document.getElementById('empty-hint');
const handsfreeSwitch = document.getElementById('handsfree-switch');
const handsfreeWarning = document.getElementById('handsfree-warning');
const errorToast = document.getElementById('error-toast');
const textInput = document.getElementById('text-input');
const sendBtn = document.getElementById('send-btn');
const vadBtn = document.getElementById('vad-btn');

// ── Entry point ────────────────────────────────────────────────────────────
window.addEventListener('load', async () => {
  try {
    await liff.init({ liffId: window.LIFF_ID });
    if (!liff.isLoggedIn()) { liff.login(); return; }
    const profile = await liff.getProfile();
    userId = profile.userId;
    const loc = await getLocation();
    userLat = loc.lat || null;
    userLng = loc.lng || null;
    audioPlayer = new AudioPlayer();
    await connectWebSocket();
    setupMicButton();
  } catch (e) {
    showError('初始化失敗：' + e.message);
  }
});

// ── Geolocation ────────────────────────────────────────────────────────────
function getLocation() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve({});
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      () => resolve({})
    );
  });
}

// ── WebSocket to server ────────────────────────────────────────────────────
async function connectWebSocket() {
  setStatus('連線中...');
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const wsUrl = `${proto}://${location.host}/ws/voice/${encodeURIComponent(userId)}`;
  ws = new WebSocket(wsUrl);
  ws.binaryType = 'arraybuffer';

  ws.onopen = () => {
    ws.send(JSON.stringify({
      type: 'init', user_id: userId, lat: userLat, lng: userLng,
      handsfree: handsfreeEnabled,
      vad_sensitivity: vadSensitivity,
    }));
    setStatus('已連線，準備說話');
    connectAttempt = 0;
    // 免持模式重連完成後自動恢復錄音
    if (handsfreeEnabled && currentState === STATE.IDLE) startHandsfreeRecording();
  };

  ws.onmessage = (evt) => handleServerMessage(evt);

  ws.onerror = () => {};

  ws.onclose = () => {
    resetTurnState();
    if (modeSwitching) {
      modeSwitching = false;
      connectWebSocket();
      return;
    }
    if (connectAttempt < 3) {
      connectAttempt++;
      setStatus(`連線中斷，重連中… (${connectAttempt}/3)`);
      setTimeout(connectWebSocket, 2000);
    } else {
      setStatus('連線失敗');
      showError('連線已中斷，請重新整理頁面');
    }
  };
}

// ── Server message handler ─────────────────────────────────────────────────
function handleServerMessage(evt) {
  // Binary = PCM audio from AI
  if (evt.data instanceof ArrayBuffer) {
    if (currentState !== STATE.SPEAKING) {
      setState(STATE.SPEAKING);
      if (!currentAiBubble) currentAiBubble = addBubble('ai', '');
    }
    audioPlayer.play24kPCM(evt.data).catch(console.error);
    return;
  }

  let msg;
  try { msg = JSON.parse(evt.data); } catch { return; }

  if (msg.type === 'user_transcript') {
    // 使用者語音的即時轉錄（後端送累積全文，直接取代氣泡內容）
    if (!currentUserBubble) currentUserBubble = addBubble('user', '');
    currentUserBubble.textContent = msg.text;
    chat.scrollTop = chat.scrollHeight;

  } else if (msg.type === 'text_chunk') {
    aiTextAccum.push(msg.text);
    if (!currentAiBubble) {
      if (currentState !== STATE.SPEAKING) setState(STATE.SPEAKING);
      currentAiBubble = addBubble('ai', '');
    }
    appendToBubble(currentAiBubble, msg.text);

  } else if (msg.type === 'interrupted') {
    // Gemini 偵測到使用者插話（免持 barge-in）：立即停止播放、丟棄殘留音訊
    audioPlayer.interrupt();
    currentAiBubble = null;
    aiTextAccum = [];
    setState(handsfreeEnabled ? STATE.RECORDING : STATE.IDLE);

  } else if (msg.type === 'turn_complete') {
    aiTextAccum = [];
    currentAiBubble = null;
    currentUserBubble = null;
    setState(STATE.IDLE);

  } else if (msg.type === 'session_reset') {
    // 後端 Live session 重置（例如 1007 自動恢復）：停止麥克風與播放、清狀態，
    // 不送 end_of_speech 給新 session，使用者可直接再按 PTT 說話。
    // 免持模式下 WS 未斷線，ws.onopen 不會再跑，需主動重啟錄音。
    resetTurnState();
    if (handsfreeEnabled && ws && ws.readyState === WebSocket.OPEN) {
      startHandsfreeRecording();
    }

  } else if (msg.type === 'error') {
    resetTurnState();
    showError(msg.message || '語音服務發生錯誤');
  }
}

// ── AudioStreamer (AudioWorkletNode, 16kHz capture) ────────────────────────
class AudioStreamer {
  constructor() {
    this.audioContext = null;
    this.workletNode = null;
    this.mediaStream = null;
    this.isStreaming = false;
  }

  async start() {
    this.mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        sampleRate: 16000,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });

    this.audioContext = new (window.AudioContext || window.webkitAudioContext)({
      sampleRate: 16000,
    });

    await this.audioContext.audioWorklet.addModule(
      '/static/liff/audio-processors/capture.worklet.js'
    );

    this.workletNode = new AudioWorkletNode(this.audioContext, 'audio-capture-processor');
    this.workletNode.port.onmessage = (event) => {
      if (!this.isStreaming) return;
      if (event.data.type !== 'audio') return;

      // Float32 → Int16 → send as binary
      const float32 = event.data.data;
      const int16 = new Int16Array(float32.length);
      for (let i = 0; i < float32.length; i++) {
        int16[i] = Math.max(-32768, Math.min(32767, float32[i] * 32768));
      }
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(int16.buffer);
      }
    };

    const source = this.audioContext.createMediaStreamSource(this.mediaStream);
    source.connect(this.workletNode);
    this.isStreaming = true;
  }

  stop() {
    this.isStreaming = false;
    if (this.workletNode) { this.workletNode.disconnect(); this.workletNode = null; }
    if (this.audioContext) { this.audioContext.close(); this.audioContext = null; }
    if (this.mediaStream) { this.mediaStream.getTracks().forEach(t => t.stop()); this.mediaStream = null; }
  }
}

// ── AudioPlayer (AudioWorkletNode, 24kHz playback) ─────────────────────────
class AudioPlayer {
  constructor() {
    this.audioContext = null;
    this.workletNode = null;
    this.isInitialized = false;
  }

  async init() {
    if (this.isInitialized) return;
    this.audioContext = new (window.AudioContext || window.webkitAudioContext)({
      sampleRate: 24000,  // Gemini outputs 24kHz PCM
    });
    await this.audioContext.audioWorklet.addModule(
      '/static/liff/audio-processors/playback.worklet.js'
    );
    this.workletNode = new AudioWorkletNode(this.audioContext, 'pcm-processor');
    this.workletNode.connect(this.audioContext.destination);
    this.isInitialized = true;
  }

  async play24kPCM(arrayBuffer) {
    await this.init();
    if (this.audioContext.state === 'suspended') await this.audioContext.resume();

    const int16 = new Int16Array(arrayBuffer);
    const float32 = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) float32[i] = int16[i] / 32768;
    this.workletNode.port.postMessage(float32);
  }

  interrupt() {
    if (this.workletNode) this.workletNode.port.postMessage('interrupt');
  }
}

// ── Push-to-talk button ───────────────────────────────────────────────────
function setupMicButton() {
  const onPressStart = async (e) => {
    e.preventDefault();

    if (currentState === STATE.SPEAKING) {
      // Interrupt AI playback
      audioPlayer.interrupt();
      aiTextAccum = [];
      currentAiBubble = null;
      currentUserBubble = null;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'interrupt' }));
      }
      setState(STATE.IDLE);
      return;
    }

    if (currentState !== STATE.IDLE || handsfreeEnabled) return;

    setState(STATE.RECORDING);
    currentUserBubble = addBubble('user', '🎤 說話中...');

    // PTT：自動 VAD 已停用，按下時顯式標記說話開始
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'start_of_speech' }));
    }

    try {
      audioStreamer = new AudioStreamer();
      await audioStreamer.start();
    } catch (e) {
      releaseMic();
      reportMicError(e, 'ptt');
      // 已送出 start_of_speech，必須補上結束信號關閉 activity
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'end_of_speech' }));
      }
      setState(STATE.IDLE);
      return;
    }

    // Race: user released before getUserMedia resolved
    if (currentState !== STATE.RECORDING) {
      audioStreamer.stop();
      audioStreamer = null;
    }
  };

  const onPressEnd = (e) => {
    e.preventDefault();
    if (currentState !== STATE.RECORDING) return;

    if (audioStreamer) { audioStreamer.stop(); audioStreamer = null; }

    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'end_of_speech' }));
    }

    // 轉錄結果稍後由 user_transcript 事件補上；先顯示等待狀態
    if (currentUserBubble && currentUserBubble.textContent === '🎤 說話中...') {
      currentUserBubble.textContent = '…';
    }
    setState(STATE.SPEAKING);
  };

  micBtn.addEventListener('mousedown', onPressStart);
  micBtn.addEventListener('mouseup', onPressEnd);
  micBtn.addEventListener('touchstart', onPressStart, { passive: false });
  micBtn.addEventListener('touchend', onPressEnd, { passive: false });

  // Hands-free toggle
  handsfreeSwitch.addEventListener('click', toggleHandsfree);

  // 文字輸入 fallback（不方便說話的場合）
  sendBtn.addEventListener('click', sendTextMessage);
  textInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); sendTextMessage(); }
  });
}

// ── Text input fallback ────────────────────────────────────────────────────
function sendTextMessage() {
  const text = textInput.value.trim();
  if (!text) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    showError('尚未連線，請稍候再試');
    return;
  }
  if (currentState === STATE.RECORDING) return;
  ws.send(JSON.stringify({ type: 'text', text }));
  addBubble('user', text);
  textInput.value = '';
  setState(STATE.SPEAKING);
}

// ── VAD sensitivity (hands-free noisy environment) ─────────────────────────
function toggleVadSensitivity() {
  vadSensitivity = vadSensitivity === 'low' ? null : 'low';
  vadBtn.classList.toggle('on', vadSensitivity === 'low');
  // 靈敏度在連線時決定，免持模式下需要重連套用
  if (handsfreeEnabled && ws && ws.readyState === WebSocket.OPEN) {
    if (audioStreamer) { audioStreamer.stop(); audioStreamer = null; }
    setState(STATE.IDLE);
    modeSwitching = true;
    ws.close();
  }
}

// ── Hands-free mode ────────────────────────────────────────────────────────
function toggleHandsfree() {
  handsfreeEnabled = !handsfreeEnabled;
  handsfreeSwitch.classList.toggle('on', handsfreeEnabled);
  handsfreeWarning.classList.toggle('visible', handsfreeEnabled);

  // VAD 模式在連線時決定（PTT 停用自動 VAD / 免持啟用），切換必須重連。
  // 重連完成後 onopen 會在免持模式自動恢復錄音。
  if (audioStreamer) { audioStreamer.stop(); audioStreamer = null; }
  setState(STATE.IDLE);
  if (ws && ws.readyState === WebSocket.OPEN) {
    modeSwitching = true;
    ws.close();
  }
}

async function startHandsfreeRecording() {
  if (currentState !== STATE.IDLE) return;
  setState(STATE.RECORDING);
  try {
    audioStreamer = new AudioStreamer();
    await audioStreamer.start();
  } catch (e) {
    releaseMic();
    reportMicError(e, 'handsfree');
    setState(STATE.IDLE);
    handsfreeEnabled = false;
    handsfreeSwitch.classList.remove('on');
    handsfreeWarning.classList.remove('visible');
  }
}

function stopHandsfreeRecording() {
  if (audioStreamer) { audioStreamer.stop(); audioStreamer = null; }
  setState(STATE.IDLE);
}

// ── UI helpers ─────────────────────────────────────────────────────────────
function setState(newState) {
  currentState = newState;
  micBtn.className = '';
  if (newState === STATE.RECORDING) {
    micBtn.classList.add('recording');
    micBtn.textContent = '🎤';
    setStatus('● 錄音中，放開送出');
  } else if (newState === STATE.SPEAKING) {
    micBtn.classList.add('speaking');
    micBtn.textContent = '🔊';
    setStatus('🔊 AI 說話中，點擊打斷');
  } else {
    micBtn.textContent = '🎤';
    setStatus(handsfreeEnabled ? '🟢 免持模式' : '待機中');
  }
}

function setStatus(text) { statusText.textContent = text; }

function addBubble(type, text) {
  if (emptyHint) emptyHint.style.display = 'none';
  const wrapper = document.createElement('div');
  const label = document.createElement('div');
  label.className = 'bubble-label';
  label.textContent = type === 'ai' ? '🤖 AI' : '你';
  const bubble = document.createElement('div');
  bubble.className = `bubble ${type}`;
  bubble.textContent = text;
  wrapper.appendChild(label);
  wrapper.appendChild(bubble);
  chat.appendChild(wrapper);
  chat.scrollTop = chat.scrollHeight;
  return bubble;
}

function appendToBubble(bubble, text) {
  bubble.textContent += text;
  chat.scrollTop = chat.scrollHeight;
}

// start() 可能在中途失敗（getUserMedia 已拿到麥克風，之後的 AudioContext／
// addModule 才失敗）。不釋放的話麥克風音軌會一直被占住，手機上下一次申請
// 可能直接失敗，變成「一切換免持就被關掉」的循環。
function releaseMic() {
  if (audioStreamer) {
    try { audioStreamer.stop(); } catch { /* 已在失敗路徑上，盡力釋放即可 */ }
    audioStreamer = null;
  }
}

// 收到 session_reset / error 或 ws.onclose 時統一清理進行中的錄音、播放與氣泡狀態，
// 避免麥克風在沒有 activity_start 的狀態下繼續往新 session 送 PCM。
function resetTurnState() {
  releaseMic();
  if (audioPlayer) audioPlayer.interrupt();
  currentUserBubble = null;
  currentAiBubble = null;
  aiTextAccum = [];
  setState(STATE.IDLE);
}

// 麥克風啟動失敗：顯示真正的錯誤，並回報伺服器寫進 Cloud Run log。
// 原本一律顯示「請允許麥克風權限」，把非權限類錯誤（例如裝置被占用的
// NotReadableError）也蓋掉，伺服器端完全看不到手機上發生了什麼。
function reportMicError(e, where) {
  const name = (e && e.name) || 'Error';
  const detail = String((e && e.message) || e || '').slice(0, 200);
  if (name === 'NotAllowedError') {
    showError('請允許麥克風權限才能使用語音功能');
  } else {
    showError(`麥克風啟動失敗（${name}）${detail ? '：' + detail : ''}`);
  }
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({
      type: 'client_error', where, name, message: detail,
      ua: navigator.userAgent.slice(0, 200),
    }));
  }
}

function showError(msg) {
  errorToast.textContent = msg;
  errorToast.classList.add('visible');
  setTimeout(() => errorToast.classList.remove('visible'), 4000);
}
