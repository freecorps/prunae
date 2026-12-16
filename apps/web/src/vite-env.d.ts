/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Opt-in flag for the hosted prunae.dev marketing landing page (off by default for self-hosters). */
  readonly VITE_ENABLE_LANDING?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
