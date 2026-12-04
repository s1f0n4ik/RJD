import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const FONTS = path.resolve(__dirname, '../../shit/frontend/public/fonts');
const NAMES = ['inter-latin.woff2', 'inter-cyrillic.woff2', 'jetbrains-mono-latin.woff2', 'jetbrains-mono-cyrillic.woff2'];

// Шрифты интерфейса мастера: в разработке отдаются с диска, в сборку копируются в /fonts
function masterFonts(): Plugin {
    return {
        name: 'master-fonts',
        configureServer(server) {
            server.middlewares.use((req, res, next) => {
                const name = (req.url || '').match(/^\/fonts\/([\w-]+\.woff2)$/)?.[1];
                if (!name || !NAMES.includes(name)) return next();
                res.setHeader('Content-Type', 'font/woff2');
                fs.createReadStream(path.join(FONTS, name)).pipe(res);
            });
        },
        generateBundle() {
            for (const name of NAMES) {
                this.emitFile({ type: 'asset', fileName: `fonts/${name}`, source: fs.readFileSync(path.join(FONTS, name)) });
            }
        },
    };
}

export default defineConfig({
    plugins: [react(), masterFonts()],
    publicDir: false,
    server: {
        host: '127.0.0.1',
        fs: { allow: ['../..'] },
        proxy: { '/api': 'http://127.0.0.1:5191', '/protocols': 'http://127.0.0.1:5191' },
    },
    build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 900 },
});
