// src/types.d.ts
export {};

declare global {
  interface Window {
    api: {
      getScript: (name: string) => Promise<string>;
      secretStatus: () => Promise<{ configured: boolean; masked: string }>;
      secretSet: (v: string) => Promise<{ ok: boolean; error?: string }>;
      chat: (messages: any[], model?: string) => Promise<{ ok: boolean; content?: string; error?: string; code?: string }>;
      globalSearch: (query: string, count?: number) => Promise<{ ok: boolean; items?: any[]; error?: string }>;
      cacheGet: (id: string) => Promise<any>;
      cacheSet: (id: string, data: any) => Promise<boolean>;
      historyAdd: (item: any) => Promise<boolean>;
      historyList: () => Promise<any[]>;
      likesAdd: (item: any) => Promise<boolean>;
      likesList: () => Promise<any[]>;
    };
  }

  namespace JSX {
    interface IntrinsicElements {
      webview: React.DetailedHTMLProps<any, any>;
    }
  }
}
