import * as Y from 'yjs';
import { WebrtcProvider } from 'y-webrtc';
import { MonacoBinding } from 'y-monaco';
import * as monaco from 'monaco-editor';
import { 
  initEncryption, 
  generateKey, 
  setKey, 
  getKey, 
  encrypt, 
  decrypt 
} from './encryption.js';

const STORAGE_KEY_DOC = 'yjs-doc-state';
const STORAGE_KEY_VECTOR = 'yjs-vector-clock';

let editor;
let ydoc;
let provider;
let binding;
let ytext;
let isReconnecting = false;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 10;
let userState = null;

let sandboxIframe;
let sandboxReady = false;
let executionId = 0;

const elements = {
  statusIndicator: document.getElementById('statusIndicator'),
  connectionStatus: document.getElementById('connectionStatus'),
  peerCount: document.getElementById('peerCount'),
  runBtn: document.getElementById('runBtn'),
  shareBtn: document.getElementById('shareBtn'),
  copyKeyBtn: document.getElementById('copyKeyBtn'),
  connectionPanel: document.getElementById('connectionPanel'),
  roomName: document.getElementById('roomName'),
  generateRoomBtn: document.getElementById('generateRoomBtn'),
  secretKey: document.getElementById('secretKey'),
  generateKeyBtn: document.getElementById('generateKeyBtn'),
  toggleKeyBtn: document.getElementById('toggleKeyBtn'),
  connectBtn: document.getElementById('connectBtn'),
  disconnectBtn: document.getElementById('disconnectBtn'),
  shareLink: document.getElementById('shareLink'),
  copyLinkBtn: document.getElementById('copyLinkBtn'),
  cursorPosition: document.getElementById('cursorPosition'),
  toast: document.getElementById('toast'),
  outputPanel: document.getElementById('outputPanel'),
  outputContent: document.getElementById('outputContent'),
  clearOutputBtn: document.getElementById('clearOutputBtn'),
  toggleOutputBtn: document.getElementById('toggleOutputBtn'),
  sandboxIframe: document.getElementById('sandboxIframe')
};

function showToast(message, type = 'info') {
  elements.toast.textContent = message;
  elements.toast.className = `toast show ${type}`;
  setTimeout(() => {
    elements.toast.classList.remove('show');
  }, 3000);
}

function formatValue(value, depth = 0) {
  if (depth > 5) return '[Circular]';
  
  const type = typeof value;
  
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number' || type === 'boolean') return String(value);
  if (type === 'function') return value.toString().split('\n')[0] + ' {...}';
  
  if (Array.isArray(value)) {
    const items = value.map(v => formatValue(v, depth + 1)).join(', ');
    return `[${items}]`;
  }
  
  if (type === 'object') {
    try {
      const entries = Object.entries(value)
        .slice(0, 10)
        .map(([k, v]) => `${k}: ${formatValue(v, depth + 1)}`)
        .join(', ');
      const more = Object.keys(value).length > 10 ? ', ...' : '';
      return `{ ${entries}${more} }`;
    } catch (e) {
      return '[Object]';
    }
  }
  
  return String(value);
}

function addOutputItem(type, value, label = '') {
  const placeholder = elements.outputContent.querySelector('.output-placeholder');
  if (placeholder) {
    placeholder.remove();
  }
  
  const item = document.createElement('div');
  item.className = `output-item ${type}`;
  
  const timestamp = new Date().toLocaleTimeString();
  const typeLabel = label || type.toUpperCase();
  
  let valueClass = 'output-value';
  if (typeof value === 'string') valueClass += ' string';
  else if (typeof value === 'number') valueClass += ' number';
  else if (typeof value === 'boolean') valueClass += ' boolean';
  else if (value === undefined) valueClass += ' undefined';
  else if (value === null) valueClass += ' null';
  
  const formattedValue = typeof value === 'string' ? value : formatValue(value);
  
  item.innerHTML = `
    <div class="output-type">${typeLabel}</div>
    <div class="${valueClass}">${formattedValue}</div>
    <div class="output-timestamp">${timestamp}</div>
  `;
  
  elements.outputContent.appendChild(item);
  elements.outputContent.scrollTop = elements.outputContent.scrollHeight;
}

function clearOutput() {
  elements.outputContent.innerHTML = `
    <div class="output-placeholder">
      点击「运行代码」按钮执行编辑器中的 JavaScript 代码
    </div>
  `;
}

function getSandboxContent() {
  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="UTF-8">
      <style>
        body { margin: 0; padding: 0; background: #1e1e1e; color: #d4d4d4; font-family: monospace; }
      </style>
    </head>
    <body>
      <script>
        'use strict';
        
        const originalConsole = {
          log: console.log.bind(console),
          error: console.error.bind(console),
          warn: console.warn.bind(console),
          info: console.info.bind(console),
          debug: console.debug.bind(console)
        };
        
        const blockedAPIs = [
          'fetch', 'XMLHttpRequest', 'WebSocket',
          'import', 'importScripts', 'eval',
          'localStorage', 'sessionStorage', 'indexedDB',
          'open', 'close', 'postMessage',
          'navigator', 'location', 'history'
        ];
        
        const safeWindow = new Proxy({}, {
          get(target, prop) {
            if (blockedAPIs.includes(prop)) {
              throw new Error(\`API '\${prop}' is blocked in sandbox\`);
            }
            if (prop === 'console') return safeConsole;
            if (prop === 'window' || prop === 'self') return safeWindow;
            if (prop === 'globalThis') return safeWindow;
            if (typeof prop === 'symbol') return undefined;
            return undefined;
          },
          set() {
            return false;
          }
        });
        
        const safeConsole = {
          log: (...args) => sendToParent('log', args),
          error: (...args) => sendToParent('error', args),
          warn: (...args) => sendToParent('warn', args),
          info: (...args) => sendToParent('info', args),
          debug: (...args) => sendToParent('debug', args),
          clear: () => sendToParent('clear', [])
        };
        
        function sendToParent(type, args) {
          window.parent.postMessage({
            type: 'sandbox-output',
            outputType: type,
            value: serializeArgs(args)
          }, '*');
        }
        
        function serializeArgs(args) {
          return args.map(arg => {
            try {
              if (typeof arg === 'string') return arg;
              return JSON.stringify(arg);
            } catch (e) {
              return String(arg);
            }
          });
        }
        
        function executeCode(code, execId) {
          try {
            sendToParent('info', ['Executing code...']);
            
            const wrappedCode = \`
              'use strict';
              return (function() {
                \${code}
              }).call(safeWindow);
            \`;
            
            const func = new Function('safeWindow', wrappedCode);
            const result = func(safeWindow);
            
            try {
              const serialized = JSON.stringify(result);
              window.parent.postMessage({
                type: 'sandbox-return',
                executionId: execId,
                value: serialized
              }, '*');
            } catch (e) {
              window.parent.postMessage({
                type: 'sandbox-return',
                executionId: execId,
                value: JSON.stringify(String(result))
              }, '*');
            }
          } catch (error) {
            window.parent.postMessage({
              type: 'sandbox-error',
              executionId: execId,
              error: {
                name: error.name,
                message: error.message,
                stack: error.stack
              }
            }, '*');
          }
        }
        
        window.addEventListener('message', (event) => {
          const data = event.data;
          if (data.type === 'execute-code') {
            executeCode(data.code, data.executionId);
          }
        });
        
        window.parent.postMessage({ type: 'sandbox-ready' }, '*');
      </script>
    </body>
    </html>
  `;
}

function initSandbox() {
  sandboxIframe = elements.sandboxIframe;
  const blob = new Blob([getSandboxContent()], { type: 'text/html' });
  const url = URL.createObjectURL(blob);
  sandboxIframe.src = url;
  
  window.addEventListener('message', handleSandboxMessage);
}

let pendingExecution = null;

function handleSandboxMessage(event) {
  const data = event.data;
  
  switch (data.type) {
    case 'sandbox-ready':
      sandboxReady = true;
      showToast('代码沙箱已就绪', 'success');
      break;
      
    case 'sandbox-output':
      const outputType = data.outputType;
      const value = data.value.join(' ');
      addOutputItem(outputType === 'error' ? 'error' : outputType === 'warn' ? 'log' : 'log', value, outputType.toUpperCase());
      break;
      
    case 'sandbox-return':
      if (pendingExecution && pendingExecution.id === data.executionId) {
        clearTimeout(pendingExecution.timeout);
        try {
          const result = JSON.parse(data.value);
          addOutputItem('return', result, 'RETURN');
        } catch (e) {
          addOutputItem('return', data.value, 'RETURN');
        }
        pendingExecution = null;
      }
      break;
      
    case 'sandbox-error':
      if (pendingExecution && pendingExecution.id === data.executionId) {
        clearTimeout(pendingExecution.timeout);
        pendingExecution = null;
      }
      const error = data.error;
      addOutputItem('error', `${error.name}: ${error.message}\n${error.stack}`, 'ERROR');
      break;
  }
}

function runCode() {
  if (!sandboxReady) {
    showToast('沙箱尚未就绪，请稍候...', 'error');
    return;
  }
  
  const code = editor.getValue();
  if (!code.trim()) {
    showToast('请先输入代码', 'info');
    return;
  }
  
  executionId++;
  const currentId = executionId;
  
  addOutputItem('info', '━━━━━━━━━━━━━━━━━━━━', 'EXECUTION #' + currentId);
  
  if (pendingExecution) {
    clearTimeout(pendingExecution.timeout);
  }
  
  pendingExecution = {
    id: currentId,
    timeout: setTimeout(() => {
      addOutputItem('error', '执行超时 (5秒)', 'TIMEOUT');
      pendingExecution = null;
    }, 5000)
  };
  
  sandboxIframe.contentWindow.postMessage({
    type: 'execute-code',
    code: code,
    executionId: currentId
  }, '*');
}

function generateRandomRoom() {
  return 'room-' + Math.random().toString(36).substring(2, 10);
}

function initMonacoEditor() {
  editor = monaco.editor.create(document.getElementById('monacoEditor'), {
    value: '',
    language: 'javascript',
    theme: 'vs-dark',
    automaticLayout: true,
    fontSize: 14,
    minimap: {
      enabled: true
    },
    scrollBeyondLastLine: false,
    cursorBlinking: 'smooth',
    smoothScrolling: true,
    renderWhitespace: 'selection'
  });

  editor.onDidChangeCursorPosition((e) => {
    elements.cursorPosition.textContent = `行 ${e.position.lineNumber}, 列 ${e.position.column}`;
  });

  return editor;
}

function saveDocState(roomName) {
  if (!ydoc) return;
  try {
    const state = Y.encodeStateAsUpdate(ydoc);
    const vector = Y.encodeStateVector(ydoc);
    const storageKey = `${STORAGE_KEY_DOC}-${roomName}`;
    const vectorKey = `${STORAGE_KEY_VECTOR}-${roomName}`;
    localStorage.setItem(storageKey, JSON.stringify(Array.from(state)));
    localStorage.setItem(vectorKey, JSON.stringify(Array.from(vector)));
  } catch (e) {
    console.warn('Failed to save document state:', e);
  }
}

function loadDocState(roomName) {
  try {
    const storageKey = `${STORAGE_KEY_DOC}-${roomName}`;
    const savedState = localStorage.getItem(storageKey);
    if (savedState) {
      const state = new Uint8Array(JSON.parse(savedState));
      return state;
    }
  } catch (e) {
    console.warn('Failed to load document state:', e);
  }
  return null;
}

function initYdoc() {
  if (!ydoc) {
    ydoc = new Y.Doc();
    
    ydoc.on('update', () => {
      const roomName = elements.roomName.value.trim();
      if (roomName && provider && provider.shouldConnect) {
        saveDocState(roomName);
      }
    });
    
    ytext = ydoc.getText('monaco');
  }
  return ydoc;
}

async function initYjs(roomName) {
  initYdoc();
  
  const savedState = loadDocState(roomName);
  if (savedState && savedState.length > 0) {
    try {
      Y.applyUpdate(ydoc, savedState);
      showToast('已恢复本地文档状态', 'info');
    } catch (e) {
      console.warn('Failed to apply saved state:', e);
    }
  }
  
  const key = await getKey();
  
  if (provider) {
    try {
      provider.disconnect();
      provider.destroy();
    } catch (e) {
      console.warn('Error cleaning up old provider:', e);
    }
    provider = null;
  }
  
  provider = new WebrtcProvider(
    roomName,
    ydoc,
    {
      password: key,
      maxConns: 20,
      filterBcConns: true,
      peerOpts: {
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' },
          { urls: 'stun:stun2.l.google.com:19302' }
        ]
      }
    }
  );
  
  provider.on('peers', (peers) => {
    const peerCount = Object.values(peers).reduce((acc, arr) => acc + arr.length, 0);
    elements.peerCount.textContent = `${peerCount} 个对等方`;
    if (peerCount > 0) {
      showToast(`当前有 ${peerCount} 个协作者在线`, 'success');
    }
  });
  
  provider.on('status', (event) => {
    if (event.status === 'connected') {
      isReconnecting = false;
      reconnectAttempts = 0;
      elements.statusIndicator.classList.add('connected');
      elements.connectionStatus.textContent = '已连接';
      elements.connectBtn.disabled = true;
      elements.disconnectBtn.disabled = false;
      elements.copyLinkBtn.disabled = false;
      updateShareLink();
      
      if (provider.awareness && userState) {
        provider.awareness.setLocalStateField('user', userState);
      }
      
      showToast('已连接到协同房间', 'success');
    } else if (event.status === 'disconnected') {
      elements.statusIndicator.classList.remove('connected');
      elements.connectionStatus.textContent = '已断开';
      elements.connectBtn.disabled = false;
      elements.disconnectBtn.disabled = true;
      elements.copyLinkBtn.disabled = true;
      
      saveDocState(roomName);
      
      if (!isReconnecting && reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
        scheduleReconnect(roomName);
      }
      
      showToast('已断开连接，正在尝试重连...', 'info');
    }
  });
  
  provider.on('synced', (synced) => {
    if (synced) {
      saveDocState(roomName);
      showToast('文档同步完成', 'success');
    }
  });
  
  provider.awareness.on('change', () => {
    saveDocState(roomName);
  });
  
  if (binding) {
    try {
      binding.destroy();
    } catch (e) {
      console.warn('Error destroying old binding:', e);
    }
    binding = null;
  }
  
  binding = new MonacoBinding(
    ytext,
    editor.getModel(),
    new Set([editor]),
    provider.awareness
  );
  
  if (!userState) {
    const userColor = '#' + Math.floor(Math.random()*16777215).toString(16);
    userState = {
      name: '用户 ' + Math.floor(Math.random() * 1000),
      color: userColor,
      colorLight: userColor + '33'
    };
  }
  provider.awareness.setLocalStateField('user', userState);
  
  return { ydoc, provider, binding };
}

function scheduleReconnect(roomName) {
  if (isReconnecting) return;
  
  isReconnecting = true;
  reconnectAttempts++;
  
  const delay = Math.min(1000 * Math.pow(2, reconnectAttempts - 1), 30000);
  
  setTimeout(async () => {
    if (!provider || provider.shouldConnect === false) {
      isReconnecting = false;
      return;
    }
    
    try {
      showToast(`正在尝试重连 (${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})...`, 'info');
      provider.connect();
    } catch (e) {
      console.warn('Reconnect attempt failed:', e);
      if (reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
        isReconnecting = false;
        scheduleReconnect(roomName);
      } else {
        showToast('重连失败，请手动重新连接', 'error');
        isReconnecting = false;
      }
    }
  }, delay);
}

async function connect() {
  const roomName = elements.roomName.value.trim() || generateRandomRoom();
  const secretKey = elements.secretKey.value.trim();
  
  if (!secretKey) {
    showToast('请输入或生成加密密钥', 'error');
    return;
  }
  
  const keyValid = await setKey(secretKey);
  if (!keyValid) {
    showToast('无效的密钥格式', 'error');
    return;
  }
  
  isReconnecting = false;
  reconnectAttempts = 0;
  
  await initYjs(roomName);
  
  if (provider) {
    provider.shouldConnect = true;
    provider.connect();
  }
  
  elements.connectionPanel.classList.remove('open');
}

function disconnect() {
  const roomName = elements.roomName.value.trim();
  
  if (provider) {
    provider.shouldConnect = false;
    
    try {
      if (provider.awareness) {
        provider.awareness.setLocalState(null);
      }
    } catch (e) {
      console.warn('Error clearing awareness state:', e);
    }
    
    try {
      provider.disconnect();
      provider.destroy();
    } catch (e) {
      console.warn('Error disconnecting provider:', e);
    }
    provider = null;
  }
  
  isReconnecting = false;
  reconnectAttempts = 0;
  
  if (roomName) {
    saveDocState(roomName);
  }
  
  elements.statusIndicator.classList.remove('connected');
  elements.connectionStatus.textContent = '未连接';
  elements.peerCount.textContent = '0 个对等方';
  elements.connectBtn.disabled = false;
  elements.disconnectBtn.disabled = true;
  elements.copyLinkBtn.disabled = true;
  elements.shareLink.value = '';
  
  showToast('已断开连接', 'info');
}

function updateShareLink() {
  const roomName = elements.roomName.value.trim();
  const secretKey = elements.secretKey.value.trim();
  
  if (roomName && secretKey) {
    const url = new URL(window.location.href);
    url.searchParams.set('room', roomName);
    url.searchParams.set('key', secretKey);
    elements.shareLink.value = url.toString();
  }
}

function loadFromUrlParams() {
  const urlParams = new URLSearchParams(window.location.search);
  const room = urlParams.get('room');
  const key = urlParams.get('key');
  
  if (room) {
    elements.roomName.value = room;
  }
  
  if (key) {
    elements.secretKey.value = key;
  }
}

async function init() {
  await initEncryption();
  
  initMonacoEditor();
  
  initSandbox();
  
  loadFromUrlParams();
  
  elements.runBtn.addEventListener('click', runCode);
  
  elements.clearOutputBtn.addEventListener('click', clearOutput);
  
  elements.toggleOutputBtn.addEventListener('click', () => {
    elements.outputPanel.classList.toggle('collapsed');
    const isCollapsed = elements.outputPanel.classList.contains('collapsed');
    elements.toggleOutputBtn.textContent = isCollapsed ? '展开' : '收起';
  });
  
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      runCode();
    }
  });
  
  elements.generateRoomBtn.addEventListener('click', () => {
    elements.roomName.value = generateRandomRoom();
  });
  
  elements.generateKeyBtn.addEventListener('click', async () => {
    elements.secretKey.value = await generateKey();
  });
  
  elements.toggleKeyBtn.addEventListener('click', () => {
    const type = elements.secretKey.type === 'password' ? 'text' : 'password';
    elements.secretKey.type = type;
    elements.toggleKeyBtn.textContent = type === 'password' ? '显示' : '隐藏';
  });
  
  elements.connectBtn.addEventListener('click', connect);
  
  elements.disconnectBtn.addEventListener('click', disconnect);
  
  elements.shareBtn.addEventListener('click', () => {
    elements.connectionPanel.classList.toggle('open');
  });
  
  elements.copyKeyBtn.addEventListener('click', () => {
    const key = elements.secretKey.value;
    if (key) {
      navigator.clipboard.writeText(key).then(() => {
        showToast('密钥已复制到剪贴板', 'success');
      });
    }
  });
  
  elements.copyLinkBtn.addEventListener('click', () => {
    const link = elements.shareLink.value;
    if (link) {
      navigator.clipboard.writeText(link).then(() => {
        showToast('分享链接已复制到剪贴板', 'success');
      });
    }
  });
  
  if (elements.roomName.value && elements.secretKey.value) {
    showToast('检测到房间和密钥，点击「连接」开始协同编辑', 'info');
  }
}

window.addEventListener('beforeunload', () => {
  const roomName = elements.roomName.value.trim();
  
  if (roomName && ydoc) {
    saveDocState(roomName);
  }
  
  if (provider) {
    try {
      if (provider.awareness) {
        provider.awareness.setLocalState(null);
      }
    } catch (e) {
      console.warn('Error clearing awareness on unload:', e);
    }
    
    try {
      provider.disconnect();
    } catch (e) {
      console.warn('Error disconnecting on unload:', e);
    }
  }
  
  if (binding) {
    try {
      binding.destroy();
    } catch (e) {
      console.warn('Error destroying binding on unload:', e);
    }
  }
  
  if (editor) {
    try {
      editor.dispose();
    } catch (e) {
      console.warn('Error disposing editor on unload:', e);
    }
  }
});

init();
