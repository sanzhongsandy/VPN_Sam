
import { connect } from "cloudflare:sockets";
import { createHash } from "node:crypto";

const HOST = "tj.4u2x.com";
const NAME = "SamVPN";
const MAX_NODES = 5;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export default {
    async fetch(request, env) {
        const password = String(
            env.PASSWORD || env.pswd ||
            env.UUID || env.uuid ||
            env.TOKEN || ""
        );

        if (!password) {
            return new Response("PASSWORD is required", {
                status: 503
            });
        }

        const url = new URL(request.url);

        if (request.headers.get("Upgrade")
            ?.toLowerCase() === "websocket") {
            const hash = createHash("sha224")
                .update(password)
                .digest("hex");

            return handleWebSocket(request, hash);
        }

        if (
            decodeURIComponent(url.pathname) === `/${password}`
        ) {
            return subscription(request, env, password);
        }

        if (url.pathname === "/") {
            return new Response("SamVPN Lite is running", {
                headers: {
                    "Content-Type": "text/plain;charset=utf-8"
                }
            });
        }

        return new Response("Not Found", { status: 404 });
    }
};

// 节点列表：最多五个自有或授权域名
function getNodes(env) {
    const raw = env.ADD || HOST;

    return [...new Set(
        raw.split(/[\n,;]+/)
            .map(x => x.trim().toLowerCase())
            .filter(x =>
                /^[a-z0-9.-]+\.[a-z]{2,}$/.test(x)
            )
    )].slice(0, MAX_NODES);
}

// 本地生成订阅，不依赖第三方转换服务
function subscription(request, env, password) {
    const url = new URL(request.url);
    const ua = (
        request.headers.get("User-Agent") || ""
    ).toLowerCase();

    const nodes = getNodes(env);

    if (!nodes.length) {
        return new Response("No valid nodes configured", {
            status: 503
        });
    }

    const headers = {
        "Content-Type": "text/plain;charset=utf-8",
        "Cache-Control": "no-store",
        "Profile-Update-Interval": "24"
    };

    // Clash / Mihomo 订阅
    if (
        url.searchParams.has("clash") ||
        ua.includes("clash") ||
        ua.includes("mihomo")
    ) {
        const proxies = nodes.map((server, i) => ({
            name: `${NAME}-${i + 1}`,
            type: "trojan",
            server,
            port: 443,
            password,
            sni: server,
            udp: false,
            "skip-cert-verify": false,
            network: "ws",
            "ws-opts": {
                path: "/",
                headers: { Host: server }
            }
        }));

        return new Response(
            JSON.stringify({
                proxies,
                "proxy-groups": [{
                    name: NAME,
                    type: "select",
                    proxies: proxies.map(p => p.name)
                }],
                rules: [`MATCH,${NAME}`]
            }, null, 2),
            { headers }
        );
    }

    // Trojan 通用订阅
    const links = nodes.map((server, i) => {
        const params = new URLSearchParams({
            security: "tls",
            sni: server,
            type: "ws",
            host: server,
            path: "/",
            allowInsecure: "0"
        });

        return `trojan://${encodeURIComponent(password)}` +
            `@${server}:443?${params}` +
            `#${NAME}-${i + 1}`;
    }).join("\n");

    if (url.searchParams.has("raw")) {
        return new Response(links, { headers });
    }

    return new Response(btoa(links), { headers });
}

// WebSocket 连接
function handleWebSocket(request, expectedHash) {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    server.accept();

    let socket = null;
    let writer = null;
    let closed = false;
    let pending = new Uint8Array();
    let queue = Promise.resolve();

    function close() {
        if (closed) return;
        closed = true;

        if (writer) {
            try {
                writer.releaseLock();
            } catch {}
        }

        if (socket) {
            socket.close().catch(() => {});
        }

        try {
            if (server.readyState === 1) {
                server.close(1000);
            }
        } catch {}
    }

    async function receive(data) {
        if (closed) return;

        const bytes = data instanceof Blob
            ? new Uint8Array(await data.arrayBuffer())
            : new Uint8Array(data);

        if (writer) {
            await writer.write(bytes);
            return;
        }

        const combined = new Uint8Array(
            pending.length + bytes.length
        );

        combined.set(pending);
        combined.set(bytes, pending.length);
        pending = combined;

        const parsed = parseHeader(
            pending,
            expectedHash
        );

        if (!parsed) return;

        if (parsed.error) {
            close();
            return;
        }

        socket = connect({
            hostname: parsed.host,
            port: parsed.port
        });

        await socket.opened;

        if (closed) {
            await socket.close();
            return;
        }

        writer = socket.writable.getWriter();

        if (parsed.payload.length) {
            await writer.write(parsed.payload);
        }

        pending = new Uint8Array();

        socket.readable.pipeTo(
            new WritableStream({
                write(chunk) {
                    if (server.readyState !== 1) {
                        throw new Error("WebSocket closed");
                    }

                    server.send(chunk);
                }
            })
        ).catch(() => {}).finally(close);
    }

    function enqueue(data) {
        queue = queue
            .then(() => receive(data))
            .catch(close);
    }

    server.addEventListener("message", event => {
        enqueue(event.data);
    });

    server.addEventListener("close", close);
    server.addEventListener("error", close);

    // 兼容客户端 WebSocket Early Data
    const early = request.headers.get(
        "Sec-WebSocket-Protocol"
    );

    if (early) {
        try {
            const base64 = early
                .replace(/-/g, "+")
                .replace(/_/g, "/");

            const bytes = Uint8Array.from(
                atob(base64),
                c => c.charCodeAt(0)
            );

            enqueue(bytes);
        } catch {
            close();
        }
    }

    return new Response(null, {
        status: 101,
        webSocket: client
    });
}

// 解析 Trojan 请求头
function parseHeader(data, expectedHash) {
    if (data.length < 60) return null;

    const hash = decoder.decode(data.slice(0, 56));

    let diff = 0;

    for (let i = 0; i < 56; i++) {
        diff |= hash.charCodeAt(i) ^
            expectedHash.charCodeAt(i);
    }

    if (
        diff !== 0 ||
        data[56] !== 13 ||
        data[57] !== 10 ||
        data[58] !== 1
    ) {
        return { error: true };
    }

    let offset = 60;
    let host;

    switch (data[59]) {
        case 1:
            if (data.length < offset + 4) return null;

            host = Array.from(
                data.slice(offset, offset + 4)
            ).join(".");

            offset += 4;
            break;

        case 3: {
            if (data.length <= offset) return null;

            const length = data[offset++];

            if (data.length < offset + length) {
                return null;
            }

            host = decoder.decode(
                data.slice(offset, offset + length)
            );

            offset += length;
            break;
        }

        case 4: {
            if (data.length < offset + 16) return null;

            const parts = [];

            for (let i = 0; i < 16; i += 2) {
                parts.push(
                    ((data[offset + i] << 8) |
                    data[offset + i + 1]).toString(16)
                );
            }

            host = parts.join(":");
            offset += 16;
            break;
        }

        default:
            return { error: true };
    }

    if (data.length < offset + 4) return null;

    const port =
        (data[offset] << 8) | data[offset + 1];

    if (
        !host ||
        !port ||
        data[offset + 2] !== 13 ||
        data[offset + 3] !== 10
    ) {
        return { error: true };
    }

    return {
        host,
        port,
        payload: data.slice(offset + 4)
    };
}
