import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RJD = path.resolve(HERE, '../../shit/frontend');
// Сервер портала в разработке: npm run dev ходит к нему за API
const DEV_SERVER = process.env.MONITOR_DEV_SERVER || 'https://127.0.0.1:18443';

// Шрифты RJD подключены абсолютным /fonts/…: без домена такой путь ушёл бы машине,
// поэтому в портале они собираются как ресурсы сборки под /_monitor/
function rjdFonts(): Plugin {
    return {
        name: 'rjd-fonts',
        enforce: 'pre',
        transform(code, id) {
            if (!id.replace(/\\/g, '/').endsWith('/styles/tokens.css')) return null;
            return code.replace(/url\('\/fonts\//g, "url('@rjd-public/fonts/");
        },
    };
}

// Страницы портала — в корне адреса; файлы сборки на сервере лежат под /_monitor/ рядом с API
export default defineConfig(({ command }) => ({
    base: command === 'build' ? '/_monitor/' : '/',
    publicDir: false,
    plugins: [rjdFonts(), react()],
    resolve: {
        alias: {
            '@rjd-public': path.join(RJD, 'public'),
            '@rjd': path.join(RJD, 'src'),
        },
        // Модули RJD берут react из этого проекта, а не из node_modules RJD
        dedupe: ['react', 'react-dom', 'react-router-dom', 'maplibre-gl'],
    },
    server: {
        host: '127.0.0.1',
        port: 5180,
        strictPort: true,
        fs: { allow: [HERE, RJD] },
        proxy: { '/_monitor/api': { target: DEV_SERVER, changeOrigin: false, secure: false } },
    },
    build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 1500 },
}));

// Проверка, что исходники RJD на месте: без них портал собирать не из чего
if (!fs.existsSync(path.join(RJD, 'src', 'styles', 'tokens.css'))) {
    throw new Error(`RJD frontend sources not found at ${RJD}`);
}
