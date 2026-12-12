import type { ConnectionsFile } from '@shared/types';

// 格式版本固定了密钥派生参数，不接受导入文件提供的迭代次数或算法。
const FORMAT = 'mqttmountain-connections-aes-gcm-v1';
const encoder = new TextEncoder();
const additionalData = encoder.encode(FORMAT);

export interface EncryptedBackup {
    format: typeof FORMAT;
    salt: string;
    iv: string;
    ciphertext: string;
}

/** 仅导出已知字段。WebSocket 参数和内嵌的身份信息同样可能携带凭据。 */
export function publicConnections(data: ConnectionsFile): ConnectionsFile {
    return {
        selectedId: data.selectedId,
        connections: data.connections.map((item) => ({
            id: item.id,
            name: item.name,
            protocol: item.protocol,
            host: item.host.replace(/^(?:mqtts?|wss?):\/\//iu, '').split(/[/?#]/u, 1)[0].split('@').at(-1)!,
            port: item.port,
            path: item.path.split(/[?#]/u, 1)[0],
            username: '',
            password: '',
            clientId: '',
            subscriptions: item.subscriptions.map(({ topic, qos, paused }) => ({ topic, qos, paused })),
            disabledTopics: [...item.disabledTopics],
            createdAt: item.createdAt,
            updatedAt: item.updatedAt
        }))
    };
}

function encodeBytes(bytes: Uint8Array): string {
    let text = '';
    for (let i = 0; i < bytes.length; i += 8192) {
        text += String.fromCharCode(...bytes.subarray(i, i + 8192));
    }
    return btoa(text);
}

function decodeBytes(text: string) {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

async function backupKey(password: string, salt: BufferSource): Promise<CryptoKey> {
    if (!password.trim()) throw new Error('请输入备份密码');
    const secret = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
        { name: 'PBKDF2', salt, iterations: 600_000, hash: 'SHA-256' },
        secret, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
    );
}

export async function encryptConnections(data: ConnectionsFile, password: string): Promise<EncryptedBackup> {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const text = encoder.encode(JSON.stringify(data));
    try {
        const key = await backupKey(password, salt);
        const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, text);
        return { format: FORMAT, salt: encodeBytes(salt), iv: encodeBytes(iv), ciphertext: encodeBytes(new Uint8Array(ciphertext)) };
    } finally {
        text.fill(0);
    }
}

export function isEncryptedBackup(value: unknown): value is EncryptedBackup {
    return !!value && typeof value === 'object' && 'format' in value && value.format === FORMAT;
}

export async function decryptConnections(file: EncryptedBackup, password: string): Promise<unknown> {
    try {
        const salt = decodeBytes(file.salt);
        const iv = decodeBytes(file.iv);
        if (salt.length !== 16 || iv.length !== 12) throw new Error();
        const key = await backupKey(password, salt);
        const decrypted = new Uint8Array(await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv, additionalData }, key, decodeBytes(file.ciphertext)
        ));
        try {
            return JSON.parse(new TextDecoder().decode(decrypted));
        } finally {
            decrypted.fill(0);
        }
    } catch {
        throw new Error('备份密码不正确或文件已损坏');
    }
}
