import { io } from 'socket.io-client';
import { SERVER_URL } from './config';

let socket = null;

export function getSocket() {
  if (!socket) {
    socket = io(SERVER_URL, {
      transports: ['websocket'],
      autoConnect: true
    });
  }
  return socket;
}

export function resolveAsset(url) {
  if (!url) return '';
  if (url.startsWith('/public/')) return `${SERVER_URL}${url}`;
  return url;
}
