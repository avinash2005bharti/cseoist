import { Server } from 'socket.io';
import jwt from 'jsonwebtoken';
import env from '../config/env.js';
import corsOptions, { normalizeOrigin } from '../config/cors.js';

let ioInstance = null;
const activeSocketsByOrigin = new Map();

export const extractSocketClientOrigin = (headers = {}) => {
  const raw = headers?.origin || headers?.referer || '';
  if (!raw) return 'direct/same-origin';
  return normalizeOrigin(raw) || String(raw).trim();
};

export const getSocketConnectionSummary = (clientOrigin = '') => {
  const totalSockets = ioInstance?.engine?.clientsCount || 0;
  if (clientOrigin && clientOrigin !== 'direct/same-origin') {
    const originCount = activeSocketsByOrigin.get(clientOrigin)?.size || 0;
    if (originCount > 0) {
      return `connected (${originCount} active)`;
    }
  }
  return totalSockets > 0 ? `connected (${totalSockets} total)` : 'disconnected';
};

export const initSocketServer = (httpServer) => {
  const io = new Server(httpServer, {
    cors: corsOptions,
    pingTimeout: 30000,
    transports: ['websocket', 'polling'],
    perMessageDeflate: false,
  });

  // JWT handshake authentication
  io.use((socket, next) => {
    const clientOrigin = extractSocketClientOrigin(socket.handshake.headers);
    try {
      const token = socket.handshake.auth?.token || socket.handshake.headers?.authorization?.replace('Bearer ', '');

      if (!token) {
        console.warn(`[Backend Connection] Connected with frontend: ${clientOrigin} | Socket: failed (Authentication token required)`);
        return next(new Error('Authentication token required'));
      }

      const decoded = jwt.verify(token, env.JWT_ACCESS_SECRET);
      socket.user = decoded; // { id, role, isTG, teacherId, ... }
      socket.clientOrigin = clientOrigin;
      next();
    } catch (err) {
      console.warn(`[Backend Connection] Connected with frontend: ${clientOrigin} | Socket: failed (${err.message})`);
      return next(new Error('Invalid or expired socket token'));
    }
  });

  io.on('connection', (socket) => {
    const user = socket.user;
    if (!user) return;

    const clientOrigin = socket.clientOrigin || extractSocketClientOrigin(socket.handshake.headers);
    if (!activeSocketsByOrigin.has(clientOrigin)) {
      activeSocketsByOrigin.set(clientOrigin, new Set());
    }
    activeSocketsByOrigin.get(clientOrigin).add(socket.id);

    console.info(
      `[Backend Connection] Connected with frontend: ${clientOrigin} | Socket: connected (id=${socket.id}, active=${activeSocketsByOrigin.get(clientOrigin).size})`
    );

    // Join user-specific room
    socket.join(`user_${user.id}`);

    // Join role room
    if (user.role) {
      socket.join(`role_${user.role}`);
    }

    // Join TG room if user is a mentor/TG
    if (user.isTG && user.teacherId) {
      socket.join(`tg_${user.teacherId}`);
    }

    socket.on('disconnect', (reason) => {
      const set = activeSocketsByOrigin.get(clientOrigin);
      if (set) {
        set.delete(socket.id);
        if (set.size === 0) activeSocketsByOrigin.delete(clientOrigin);
      }
      const remaining = activeSocketsByOrigin.get(clientOrigin)?.size || 0;
      console.info(
        `[Backend Connection] Connected with frontend: ${clientOrigin} | Socket: disconnected (reason=${reason}, active=${remaining})`
      );
    });
  });

  ioInstance = io;
  return io;
};

export const getIO = () => {
  return ioInstance;
};

export default {
  initSocketServer,
  getIO,
  extractSocketClientOrigin,
  getSocketConnectionSummary,
};
