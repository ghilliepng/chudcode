/// <reference types="vite/client" />
import type { CommandDeckAPI } from '../shared/types';

declare global {
  interface Window {
    commandDeck: CommandDeckAPI;
  }
}
