import { createContext, useContext } from 'react';

export type AlloDestination =
  | { screen: 'inbox' | 'compose' | 'channels' | 'settings' | 'calls' }
  | { screen: 'conversation'; id: string; messageId?: string }
  | { screen: 'channel'; handle: string };

export type AlloNavigate = (destination: AlloDestination, mode?: 'push' | 'replace') => void;

export interface AlloHost {
  api: string;
  deviceName: string;
  clientId: string;
  administers: boolean;
  navigate: AlloNavigate;
  home: () => void;
  backToChannels: () => void;
  close?: () => void;
}

export const AlloHostContext = createContext<AlloHost | null>(null);
export function useAlloHost(): AlloHost {
  const value = useContext(AlloHostContext);
  if (!value) throw new Error('An Allo session is required');
  return value;
}
