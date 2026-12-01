import { wsUrl } from '../utils/constants';
import type {SystemState, WebSocketMessage} from '../types';

export class WebSocketService {
  private ws: WebSocket | null = null;
  private reconnectInterval: number = 3000;
  // @ts-ignore
    private reconnectTimer: NodeJS.Timeout | null = null;
  // Сервер шлёт состояние или пульс раз в 2 с; тишина дольше — сокет считается мёртвым
  private silenceLimitMs: number = 7000;
  private lastMessageAt: number = 0;
  private watchdog: number | null = null;

  private stopWatchdog() {
    if (this.watchdog !== null) {
      window.clearInterval(this.watchdog);
      this.watchdog = null;
    }
  }

  connect(onStateUpdate: (state: SystemState) => void, onConnectionChange: (connected: boolean) => void) {
    if (this.ws) {
      console.warn('WebSocket already connected');
      return;
    }

    const ws = new WebSocket(wsUrl('/ws'));
    this.ws = ws;

    // Тишина считается с создания: зависшее подключение тоже сбрасывается
    this.lastMessageAt = Date.now();
    this.stopWatchdog();
    this.watchdog = window.setInterval(() => {
      if (Date.now() - this.lastMessageAt > this.silenceLimitMs) this.drop(ws, onStateUpdate, onConnectionChange);
    }, 2000);

    // События старого сокета после сброса или disconnect() не трогают текущий
    ws.onopen = () => {
      if (ws !== this.ws) return;
      console.log('✅ WebSocket Connected');
      this.lastMessageAt = Date.now();
      onConnectionChange(true);

      // Отправляем подписку на обновления
      this.send({ type: 'subscribe' });
    };

    ws.onmessage = (event) => {
      if (ws !== this.ws) return;
      this.lastMessageAt = Date.now();
      try {
        const message: WebSocketMessage = JSON.parse(event.data);

        if (message.type === 'initial_state' || message.type === 'status_update') {
          // console.log('📦 State received');

          const stateData = message.data as SystemState;

          // ✅ ПРЕОБРАЗУЕМ объект cameras в массив + добавляем name
          if (stateData && stateData.cameras) {
            if (!Array.isArray(stateData.cameras)) {

              const camerasObj = stateData.cameras as any;
              // Ключ словаря — это camera_id, весь код читает его как id
              stateData.cameras = Object.entries(camerasObj).map(([id, data]: [string, any]) => ({
                id,
                ...data
              }));
            }
          } else {
            stateData.cameras = [];
          }

          // ✅ ПРЕОБРАЗУЕМ loaders
          if (stateData && stateData.loaders) {
            if (!Array.isArray(stateData.loaders)) {
              console.warn('⚠️ loaders is object, converting to array...');
              stateData.loaders = Object.values(stateData.loaders);
            }
          } else {
            stateData.loaders = [];
          }

          // console.log('📦 State updated:', {
          //   cameras: stateData.cameras.length,
          //   loaders: stateData.loaders.length
          // });

          onStateUpdate(stateData);
        }
      } catch (err) {
        console.error('❌ Parse error:', err);
      }
    };

    ws.onclose = () => {
      if (ws !== this.ws) return;
      console.log('🔌 WebSocket Disconnected');
      this.drop(ws, onStateUpdate, onConnectionChange);
    };

    ws.onerror = (error) => {
      if (ws !== this.ws) return;
      console.error('❌ WebSocket Error:', error);
    };
  }

  // Сокет бросается сразу: close() на мёртвом канале ждёт ответа сервера минутами,
  // и всё это время шапка показывала бы связь и старые данные
  private drop(
    ws: WebSocket,
    onStateUpdate: (state: SystemState) => void,
    onConnectionChange: (connected: boolean) => void
  ) {
    if (ws !== this.ws) return;
    this.stopWatchdog();
    this.ws = null;
    ws.close();
    onConnectionChange(false);

    // Автоматическое переподключение
    this.scheduleReconnect(onStateUpdate, onConnectionChange);
  }

  private scheduleReconnect(
    onStateUpdate: (state: SystemState) => void,
    onConnectionChange: (connected: boolean) => void
  ) {
    if (this.reconnectTimer) return;

    this.reconnectTimer = setTimeout(() => {
      console.log('🔄 Reconnecting WebSocket...');
      this.reconnectTimer = null;
      this.connect(onStateUpdate, onConnectionChange);
    }, this.reconnectInterval);
  }

  send(message: any) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message));
    }
  }

  disconnect() {
    this.stopWatchdog();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}

export const wsService = new WebSocketService();