let encryptionKey;
const ALGORITHM = 'AES-GCM';
const KEY_LENGTH = 256;
const IV_LENGTH = 12;

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToArrayBuffer(base64) {
  const binaryString = atob(base64);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes.buffer;
}

export async function initEncryption() {
  return true;
}

export async function generateKey() {
  const key = await crypto.subtle.generateKey(
    { name: ALGORITHM, length: KEY_LENGTH },
    true,
    ['encrypt', 'decrypt']
  );
  const exportedKey = await crypto.subtle.exportKey('raw', key);
  return arrayBufferToBase64(exportedKey);
}

export async function setKey(keyBase64) {
  try {
    const keyData = base64ToArrayBuffer(keyBase64);
    encryptionKey = await crypto.subtle.importKey(
      'raw',
      keyData,
      { name: ALGORITHM, length: KEY_LENGTH },
      false,
      ['encrypt', 'decrypt']
    );
    return true;
  } catch (e) {
    console.error('Invalid key format:', e);
    return false;
  }
}

export async function getKey() {
  if (!encryptionKey) return null;
  const exportedKey = await crypto.subtle.exportKey('raw', encryptionKey);
  return arrayBufferToBase64(exportedKey);
}

export async function encrypt(data) {
  if (!encryptionKey) {
    throw new Error('Encryption not properly initialized');
  }

  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const encodedData = typeof data === 'string' 
    ? new TextEncoder().encode(data) 
    : new Uint8Array(data);

  const ciphertext = await crypto.subtle.encrypt(
    { name: ALGORITHM, iv: iv },
    encryptionKey,
    encodedData
  );

  const combined = new Uint8Array(IV_LENGTH + ciphertext.byteLength);
  combined.set(iv);
  combined.set(new Uint8Array(ciphertext), IV_LENGTH);

  return arrayBufferToBase64(combined.buffer);
}

export async function decrypt(encryptedBase64) {
  if (!encryptionKey) {
    throw new Error('Encryption not properly initialized');
  }

  try {
    const combined = new Uint8Array(base64ToArrayBuffer(encryptedBase64));
    const iv = combined.slice(0, IV_LENGTH);
    const ciphertext = combined.slice(IV_LENGTH);

    const decrypted = await crypto.subtle.decrypt(
      { name: ALGORITHM, iv: iv },
      encryptionKey,
      ciphertext
    );

    return new TextDecoder().decode(decrypted);
  } catch (e) {
    console.error('Decryption failed:', e);
    throw new Error('Failed to decrypt message. Invalid key or corrupted data.');
  }
}

export async function encryptUpdate(update) {
  return encrypt(update);
}

export async function decryptUpdate(encryptedUpdate) {
  return decrypt(encryptedUpdate);
}

export function createEncryptedMessageHandler(originalHandler) {
  return async function(encryptedMessage, origin) {
    try {
      const decryptedMessage = await decryptUpdate(encryptedMessage);
      const parsedMessage = JSON.parse(decryptedMessage);
      originalHandler(parsedMessage, origin);
    } catch (e) {
      console.error('Failed to handle encrypted message:', e);
    }
  };
}
