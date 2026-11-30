const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

// Load .env manually (zero external dependencies) and always refresh from disk
const envPath = path.join(__dirname, '.env');
function loadEnvFile() {
    if (!fs.existsSync(envPath)) return;
    fs.readFileSync(envPath, 'utf8').split(/\r?\n/).forEach(line => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) return;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx === -1) return;
        const key = trimmed.slice(0, eqIdx).trim();
        const val = trimmed.slice(eqIdx + 1).trim();
        if (key) {
            process.env[key] = val;
        }
    });
}
loadEnvFile();

const gatewayPath = require.resolve('./netlify/functions/gateway.js');
const PORT = process.env.PORT || 8888;

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.ico': 'image/x-icon'
};

const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, `http://localhost:${PORT}`);
    const pathname = parsedUrl.pathname;

    // Route /api/gateway, /api/data, /api/tracker, or /.netlify/functions/gateway
    if (pathname === '/api/gateway' || pathname === '/api/data' || pathname === '/api/tracker' || pathname === '/.netlify/functions/gateway') {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', async () => {
            const body = Buffer.concat(chunks).toString('utf8');
            const queryStringParameters = {};
            parsedUrl.searchParams.forEach((v, k) => {
                queryStringParameters[k] = v;
            });
            if (pathname === '/api/tracker') {
                queryStringParameters.__target = 'tracker';
            }

            try {
                loadEnvFile();
                delete require.cache[gatewayPath];
                const gateway = require(gatewayPath);
                const result = await gateway.handler({
                    httpMethod: req.method,
                    path: pathname,
                    headers: req.headers,
                    queryStringParameters,
                    body
                });
                res.writeHead(result.statusCode || 200, result.headers || { 'Content-Type': 'application/json' });
                res.end(result.body || '');
            } catch (err) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ status: 'Error', message: err.message || String(err) }));
            }
        });
        return;
    }

    // Serve static files from ./public
    const publicDir = path.join(__dirname, 'public');
    const safePath = pathname === '/' ? '/index.html' : pathname;
    const filePath = path.join(publicDir, safePath.replace(/^\/+/, ''));
    if (!filePath.startsWith(publicDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not Found');
        return;
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, () => {
    console.log(`Local dev server running at http://localhost:${PORT}`);
    console.log(`Gateway active at http://localhost:${PORT}/api/gateway`);
    console.log(`GAS_PRIMARY_URL loaded: ${process.env.GAS_PRIMARY_URL ? 'YES' : 'NO'}`);
});
