/**
 * Cloudflare Worker: Static Assets (./public) + API Gateway (/api/gateway & /api/data)
 * Handles GAS Read/Write Load Balancing, Edge Cache & Groq AI HSE Assist.
 */

const DEFAULT_TIMEOUT_MS = 20000;
let roundRobinCursor = Math.floor(Math.random() * 100);

function getGasConfig(env) {
    const primary = String(env.GAS_PRIMARY_URL || '').trim();
    const rawNodes = String(env.GAS_NODES || '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);

    const readNodes = rawNodes.length > 0 ? rawNodes : (primary ? [primary] : []);
    const writeNode = primary || readNodes[0] || '';
    return { writeNode, readNodes };
}

function buildTargetUrl(baseUrl, searchParams) {
    const url = new URL(baseUrl);
    if (searchParams) {
        for (const [key, value] of searchParams.entries()) {
            if (value !== undefined && value !== null && value !== '') {
                url.searchParams.set(key, String(value));
            }
        }
    }
    return url.toString();
}

async function fetchWithTimeout(url, options, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, {
            ...options,
            redirect: 'follow',
            signal: controller.signal
        });
    } finally {
        clearTimeout(timer);
    }
}

function isValidJsonPayload(text) {
    const trimmed = String(text || '').trim();
    return trimmed.startsWith('{') || trimmed.startsWith('[');
}

function isGasQuotaError(text) {
    const t = String(text || '');
    return t.includes('Service invoked too many times') ||
        t.includes('too many scripts running simultaneously') ||
        t.includes('Exceeded maximum execution time') ||
        t.includes('Service using too much computer time');
}

function jsonResponse(bodyObj, status = 200, extraHeaders = {}) {
    return new Response(typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj), {
        status,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization',
            ...extraHeaders
        }
    });
}

async function handleGroqAiAssist(payload, env) {
    const apiKey = String(env.GROQ_API_KEY || '').trim();
    if (!apiKey) {
        return jsonResponse({ status: 'Error', message: 'GROQ_API_KEY belum dikonfigurasi di Cloudflare environment.' }, 500, { 'Cache-Control': 'no-store' });
    }

    const description = String(payload.description || '').trim();
    if (description.length < 5) {
        return jsonResponse({ status: 'Error', message: 'Detail observasi minimal 5 karakter.' }, 400, { 'Cache-Control': 'no-store' });
    }

    const findingTypes = Array.isArray(payload.findingTypes) && payload.findingTypes.length
        ? payload.findingTypes
        : ['Unsafe Actions', 'Unsafe Conditions', 'Positive Observations'];
    const hazardTypes = Array.isArray(payload.hazardTypes) && payload.hazardTypes.length
        ? payload.hazardTypes
        : ['PPE', 'Working at Height', 'Electrical', 'Housekeeping', 'Others'];
    const severities = Array.isArray(payload.severities) && payload.severities.length
        ? payload.severities
        : ['Minor', 'Major', 'Serious', 'Positive Observation'];

    const systemPrompt = [
        'Anda adalah Senior HSE Expert & Master Workplace Hazard Observer yang kritis, tajam, dan on-point.',
        'Tugas Anda: menganalisis temuan observasi lapangan, memperbaiki tata bahasa/typo teks observasi, dan mengembalikan JSON valid dengan tepat 5 field:',
        '1. "refinedDescription": Perbaiki ejaan/typo, tanda baca, dan tata bahasa dari teks observasi asli agar rapi, jelas, profesional secara K3/HSE tanpa mengubah makna maupun bahasa aslinya (maksimal 480 karakter).',
        '2. "findingType": PILIH PERSIS salah satu dari daftar ini: ' + JSON.stringify(findingTypes),
        '3. "hazardType": PILIH PERSIS salah satu dari daftar ini: ' + JSON.stringify(hazardTypes),
        '4. "severity": PILIH PERSIS salah satu dari daftar ini: ' + JSON.stringify(severities),
        '5. "recommendationAction": Tuliskan rekomendasi tindakan perbaikan/pencegahan yang spesifik, teknis, kritis, dan langsung dapat dieksekusi di lapangan (maksimal 360 karakter, gunakan bahasa yang sama dengan deskripsi observasi).',
        'Aturan penilaian:',
        '- Jika observasi berupa perilaku/praktik aman atau apresiasi positif, pilih findingType yang mengandung Positive dan severity Positive Observation.',
        '- Bedakan Unsafe Actions (perilaku/kelalaian pekerja/APD/prosedur) vs Unsafe Conditions (kondisi fisik area/alat/housekeeping/proteksi).',
        '- Untuk severity: Serious (potensi fatalitas/cedera berat seperti kerja di ketinggian tanpa harness, listrik terbuka, confined space, lifting kritis), Major (potensi cedera sedang/LTI), Minor (potensi cedera ringan/housekeeping minor).'
    ].join('\n');

    const userPrompt = [
        payload.contractor ? `Contractor: ${payload.contractor}` : '',
        payload.location ? `Location: ${payload.location}` : '',
        `Observation Detail: ${description}`
    ].filter(Boolean).join('\n');

    try {
        const resp = await fetchWithTimeout(
            'https://api.groq.com/openai/v1/chat/completions',
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${apiKey}`
                },
                body: JSON.stringify({
                    model: 'openai/gpt-oss-120b',
                    temperature: 0.2,
                    max_tokens: 600,
                    response_format: { type: 'json_object' },
                    messages: [
                        { role: 'system', content: systemPrompt },
                        { role: 'user', content: userPrompt }
                    ]
                })
            },
            20000
        );

        const data = await resp.json();
        if (!resp.ok) {
            return jsonResponse({ status: 'Error', message: (data && data.error && data.error.message) || 'Groq API error' }, resp.status || 502, { 'Cache-Control': 'no-store' });
        }

        const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
        const parsed = JSON.parse(content || '{}');

        return jsonResponse({
            status: 'Success',
            result: {
                refinedDescription: String(parsed.refinedDescription || '').trim().slice(0, 500),
                findingType: String(parsed.findingType || '').trim(),
                hazardType: String(parsed.hazardType || '').trim(),
                severity: String(parsed.severity || '').trim(),
                recommendationAction: String(parsed.recommendationAction || '').trim().slice(0, 400)
            }
        }, 200, { 'Cache-Control': 'no-store' });
    } catch (err) {
        return jsonResponse({ status: 'Error', message: 'Gagal menghubungi Groq AI: ' + (err.message || err) }, 502, { 'Cache-Control': 'no-store' });
    }
}

async function handleApiGateway(request, env, ctx) {
    if (request.method === 'OPTIONS') {
        return new Response(null, {
            status: 204,
            headers: {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type, Authorization'
            }
        });
    }

    const { writeNode, readNodes } = getGasConfig(env);
    if (!writeNode && readNodes.length === 0) {
        return jsonResponse({
            status: 'Error',
            message: 'Gateway misconfigured: set GAS_PRIMARY_URL (and optional GAS_NODES) in Cloudflare Worker environment variables.'
        }, 500);
    }

    if (request.method === 'POST') {
        const rawBody = await request.text();
        try {
            const parsedBody = JSON.parse(rawBody || '{}');
            if (parsedBody && parsedBody.action === 'aiAssist') {
                return await handleGroqAiAssist(parsedBody.data || parsedBody, env);
            }
        } catch (e) {}

        try {
            const resp = await fetchWithTimeout(
                writeNode,
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                    body: rawBody || '{}'
                },
                25000
            );
            const text = await resp.text();
            if (!resp.ok || !isValidJsonPayload(text)) {
                return jsonResponse({ status: 'Error', message: 'Primary GAS node returned an invalid response.' }, 502, { 'Cache-Control': 'no-store' });
            }
            return jsonResponse(text, 200, { 'Cache-Control': 'no-store' });
        } catch (err) {
            return jsonResponse({ status: 'Error', message: 'Primary GAS timeout: ' + (err.message || err) }, 504, { 'Cache-Control': 'no-store' });
        }
    }

    if (request.method === 'GET') {
        const reqUrl = new URL(request.url);
        const params = reqUrl.searchParams;
        const action = params.get('action') || '';
        const force = params.get('force') || '';
        const isBypass = force === '1' || force === 'true' || action === 'getDetail';

        const cache = typeof caches !== 'undefined' ? caches.default : null;
        const cacheKey = new Request(reqUrl.toString(), { method: 'GET' });
        if (cache && !isBypass) {
            const cachedResp = await cache.match(cacheKey);
            if (cachedResp) return cachedResp;
        }

        const totalNodes = readNodes.length;
        const startIndex = roundRobinCursor % totalNodes;
        roundRobinCursor = (roundRobinCursor + 1) % 1000000;

        let lastError = 'All GAS read nodes failed';
        for (let attempt = 0; attempt < totalNodes; attempt++) {
            const nodeIndex = (startIndex + attempt) % totalNodes;
            const targetUrl = buildTargetUrl(readNodes[nodeIndex], params);
            try {
                const resp = await fetchWithTimeout(targetUrl, { method: 'GET' }, DEFAULT_TIMEOUT_MS);
                const text = await resp.text();

                if (!resp.ok || !isValidJsonPayload(text) || isGasQuotaError(text)) {
                    lastError = `Node ${nodeIndex + 1} invalid/quota response (HTTP ${resp.status})`;
                    continue;
                }

                const cacheControl = isBypass
                    ? 'public, max-age=0, s-maxage=5, stale-while-revalidate=30'
                    : 'public, max-age=0, s-maxage=30, stale-while-revalidate=300';

                const finalResp = jsonResponse(text, 200, {
                    'Cache-Control': cacheControl,
                    'Vary': 'Accept-Encoding',
                    'X-Gateway-Node': `node-${nodeIndex + 1}`
                });

                if (cache && !isBypass && ctx && ctx.waitUntil) {
                    ctx.waitUntil(cache.put(cacheKey, finalResp.clone()));
                }
                return finalResp;
            } catch (err) {
                lastError = `Node ${nodeIndex + 1} error: ${err.message || err}`;
            }
        }

        return jsonResponse({ status: 'Error', message: lastError }, 502, { 'Cache-Control': 'no-store' });
    }

    return jsonResponse({ status: 'Error', message: 'Method not allowed' }, 405);
}

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        if (url.pathname === '/api/tracker') {
            const trackerUrl = String(env.TRACKER_GAS_URL || env.GAS_PRIMARY_URL || '').trim();
            if (!trackerUrl) {
                return jsonResponse({ status: 'Error', message: 'TRACKER_GAS_URL belum dikonfigurasi.' }, 500);
            }
            return handleApiGateway(request, { ...env, GAS_PRIMARY_URL: trackerUrl, GAS_NODES: trackerUrl }, ctx);
        }
        if (url.pathname === '/api/gateway' || url.pathname === '/api/data') {
            return handleApiGateway(request, env, ctx);
        }
        return env.ASSETS.fetch(request);
    }
};
