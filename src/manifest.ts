import { defineManifest } from '@crxjs/vite-plugin';
import pkg from '../package.json';

export default defineManifest({
  manifest_version: 3,
  name: 'Video Info',
  version: pkg.version,
  description: pkg.description,
  minimum_chrome_version: '109',
  action: {
    default_title: 'Video Info',
    default_popup: 'src/popup/popup.html',
    default_icon: {
      '16': 'icons/icon-16.png',
      '32': 'icons/icon-32.png',
      '48': 'icons/icon-48.png',
      '128': 'icons/icon-128.png',
    },
  },
  icons: {
    '16': 'icons/icon-16.png',
    '32': 'icons/icon-32.png',
    '48': 'icons/icon-48.png',
    '128': 'icons/icon-128.png',
  },
  background: {
    service_worker: 'src/background.ts',
    type: 'module',
  },
  content_scripts: [
    {
      matches: ['<all_urls>'],
      js: ['src/content/content.ts'],
      css: ['src/content/overlay.css'],
      run_at: 'document_idle',
      all_frames: true,
    },
  ],
  // Minimal permission set — each is exercised by the code:
  //   webRequest    — observe media URLs as the page requests them
  //   webNavigation — reset per-tab state on top-frame navigation
  //   tabs          — read the active tab in the popup + message content scripts
  permissions: ['webRequest', 'webNavigation', 'tabs'],
  host_permissions: ['<all_urls>'],
});
