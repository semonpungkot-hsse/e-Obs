/**
 * Netlify Function: API Gateway, Edge Cache & Load Balancer for Google Apps Script
 *
 * Environment Variables (set in Netlify Dashboard -> Site Settings -> Environment Variables):
 * - GAS_PRIMARY_URL : Primary GAS Web App URL (Read/Write with LockService)
 * - GAS_NODES       : Comma-separated list of GAS Web App URLs for Read Load Balancing
 *                     (e.g. "https://script.google.com/macros/s/NODE1/exec,https://script.google.com/macros/s/NODE2/exec")
 */

const DEFAULT_TIMEOUT_MS = 20000;
let roundRobinCursor = Math.floor(Math.random() * 100);

function getGasConfig() {
    const primary = (process.env.GAS_PRIMARY_URL || '').trim();
    const rawNodes = (process.env.GAS_NODES || '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);

    const readNodes = rawNodes.length > 0 ? rawNodes : (primary ? [primary] : []);
    const writeNode = primary || readNodes[0] || '';

    return { writeNode, readNodes };
}

function buildTargetUrl(baseUrl, queryParams) {
    const url = new URL(baseUrl);
    if (queryParams && typeof queryParams === 'object') {
        Object.entries(queryParams).forEach(([key, value]) => {
            if (value !== undefined && value !== null && value !== '') {
                url.searchParams.set(key, String(value));
            }
        });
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

async function handleGroqAiAssist(payload, corsHeaders) {
    const apiKey = (process.env.GROQ_API_KEY || '').trim();
    if (!apiKey) {
        return {
            statusCode: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
            body: JSON.stringify({ status: 'Error', message: 'GROQ_API_KEY belum dikonfigurasi di environment.' })
        };
    }

    const description = String(payload.description || '').trim();
    if (description.length < 5) {
        return {
            statusCode: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
            body: JSON.stringify({ status: 'Error', message: 'Detail observasi minimal 5 karakter.' })
        };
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
            return {
                statusCode: resp.status || 502,
                headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
                body: JSON.stringify({ status: 'Error', message: (data && data.error && data.error.message) || 'Groq API error' })
            };
        }

        const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
        const parsed = JSON.parse(content || '{}');

        return {
            statusCode: 200,
            headers: { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
            body: JSON.stringify({
                status: 'Success',
                result: {
                    refinedDescription: String(parsed.refinedDescription || '').trim().slice(0, 500),
                    findingType: String(parsed.findingType || '').trim(),
                    hazardType: String(parsed.hazardType || '').trim(),
                    severity: String(parsed.severity || '').trim(),
                    recommendationAction: String(parsed.recommendationAction || '').trim().slice(0, 400)
                }
            })
        };
    } catch (err) {
        return {
            statusCode: 502,
            headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
            body: JSON.stringify({ status: 'Error', message: 'Gagal menghubungi Groq AI: ' + (err.message || err) })
        };
    }
}

exports.handler = async (event) => {
    const corsHeaders = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    };

    if (event.httpMethod === 'OPTIONS') {
        return { statusCode: 204, headers: corsHeaders, body: '' };
    }

    const { writeNode: defaultWriteNode, readNodes: defaultReadNodes } = getGasConfig();
    const isTrackerRequest = (event.queryStringParameters && event.queryStringParameters.__target === 'tracker')
        || String(event.path || '').includes('/api/tracker');
    const trackerUrl = (process.env.TRACKER_GAS_URL || '').trim();
    const writeNode = (isTrackerRequest && trackerUrl) ? trackerUrl : defaultWriteNode;
    const readNodes = (isTrackerRequest && trackerUrl) ? [trackerUrl] : defaultReadNodes;

    if (!writeNode && readNodes.length === 0) {
        return {
            statusCode: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                status: 'Error',
                message: 'Gateway misconfigured: set GAS_PRIMARY_URL (and optional GAS_NODES) in Netlify environment variables.'
            })
        };
    }

    // 1. WRITE SPLIT & AI ASSIST
    if (event.httpMethod === 'POST') {
        try {
            const parsedBody = JSON.parse(event.body || '{}');
            if (parsedBody && parsedBody.action === 'aiAssist') {
                return await handleGroqAiAssist(parsedBody.data || parsedBody, corsHeaders);
            }
        } catch (e) {}

        try {
            const resp = await fetchWithTimeout(
                writeNode,
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                    body: event.body || '{}'
                },
                25000
            );
            const text = await resp.text();
            if (!resp.ok || !isValidJsonPayload(text)) {
                return {
                    statusCode: 502,
                    headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
                    body: JSON.stringify({ status: 'Error', message: 'Primary GAS node returned an invalid response.' })
                };
            }
            return {
                statusCode: 200,
                headers: {
                    ...corsHeaders,
                    'Content-Type': 'application/json; charset=utf-8',
                    'Cache-Control': 'no-store'
                },
                body: text
            };
        } catch (err) {
            return {
                statusCode: 504,
                headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
                body: JSON.stringify({ status: 'Error', message: 'Primary GAS timeout: ' + (err.message || err) })
            };
        }
    }

    // 2. READ SPLIT + ROUND-ROBIN + AUTOMATIC FAILOVER + EDGE CACHING
    if (event.httpMethod === 'GET') {
        const params = { ...(event.queryStringParameters || {}) };
        delete params.__target;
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

                // Jika GAS mengembalikan halaman HTML error atau pesan kuota limit, failover ke node berikutnya
                if (!resp.ok || !isValidJsonPayload(text) || isGasQuotaError(text)) {
                    lastError = `Node ${nodeIndex + 1} invalid/quota response (HTTP ${resp.status})`;
                    continue;
                }

                const isBypass = params.force === '1' || params.force === 'true' || params.action === 'getDetail';
                const cacheControl = isBypass
                    ? 'public, max-age=0, s-maxage=5, stale-while-revalidate=30'
                    : 'public, max-age=0, s-maxage=30, stale-while-revalidate=300';

                return {
                    statusCode: 200,
                    headers: {
                        ...corsHeaders,
                        'Content-Type': 'application/json; charset=utf-8',
                        'Cache-Control': cacheControl,
                        'Vary': 'Accept-Encoding',
                        'X-Gateway-Node': `node-${nodeIndex + 1}`
                    },
                    body: text
                };
            } catch (err) {
                lastError = `Node ${nodeIndex + 1} error: ${err.message || err}`;
            }
        }

        return {
            statusCode: 502,
            headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
            body: JSON.stringify({ status: 'Error', message: lastError })
        };
    }

    return {
        statusCode: 405,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'Error', message: 'Method not allowed' })
    };
};
