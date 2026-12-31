import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// https://vitejs.dev/config/
export default defineConfig(() => {
    const platform = process.env.TAURI_ENV_PLATFORM ?? process.env.TAURI_PLATFORM ?? process.platform;
    const debug = (process.env.TAURI_ENV_DEBUG ?? process.env.TAURI_DEBUG) === 'true';
    return {
        plugins: [react()],

        // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
        // prevent vite from obscuring rust errors
        clearScreen: false,
        // tauri expects a fixed port, fail if that port is not available
        server: {
            host: '127.0.0.1',
            port: 1420,
            strictPort: true,
        },
        envPrefix: ['VITE_', 'TAURI_ENV_'],
        build: {
            // Tauri supports es2021
            target: ['windows', 'win32'].includes(platform) ? 'chrome105' : 'safari11',
            // don't minify for debug builds
            minify: debug ? false : 'esbuild',
            // produce sourcemaps for debug builds
            sourcemap: debug,
        },
    };
});
