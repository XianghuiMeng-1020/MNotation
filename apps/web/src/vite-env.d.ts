/// <reference types="vite/client" />
interface ImportMetaEnv {
  readonly VITE_API_BASE?: string;
  /** "true" enables the V1 workshop pages (needs the separate hosted V1 backend). Default: off. */
  readonly VITE_ENABLE_V1_WORKSHOP?: string;
}
interface ImportMeta { readonly env: ImportMetaEnv }
