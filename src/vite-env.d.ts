/// <reference types="vite/client" />

declare module '*.css';

interface ImportMetaEnv {
  readonly VITE_API_BASE_URL?: string;
  readonly VITE_API_URL?: string;
  readonly VITE_RAZORPAY_KEY_ID?: string;
}

interface RazorpayCheckoutInstance {
  open: () => void;
  close?: () => void;
  on: (event: string, callback: (response: any) => void) => void;
}

interface RazorpayCheckoutConstructor {
  new (options: Record<string, any>): RazorpayCheckoutInstance;
}

declare global {
  interface ImportMeta {
    readonly env: ImportMetaEnv;
  }

  interface Window {
    Razorpay?: RazorpayCheckoutConstructor;
  }
}

export {};
