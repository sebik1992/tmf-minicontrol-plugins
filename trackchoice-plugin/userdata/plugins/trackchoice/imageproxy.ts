/**
 * Tiny HTTP server that re-serves TMX screenshots to TmForever clients.
 *
 * Why: the TmForever client can't load TMX images directly. TMX is https-only, and the client also
 * needs a plain http URL ending in an image extension (.jpg/.png). This is the same approach
 * tmx4ml uses (github.com/mamg22/tmx4ml, route /image/<id>.jpg).
 *
 * Only images registered by the plugin (current candidates) are served – it is not an open proxy.
 */
import http from "node:http";

export type ImageFormat = "jpg" | "png" | "unsupported";

/** Detects the format from magic bytes (TmForever can show JPEG and PNG, not WebP/GIF). */
export function detectFormat(buf: Buffer): ImageFormat {
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
    if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
    return "unsupported";
}

const MIME: Record<string, string> = { jpg: "image/jpeg", png: "image/png" };
const PATH_RE = /^\/trackchoice\/([a-z0-9_]+)\.(jpg|png)$/;

export default class ImageProxy {
    private server: http.Server | null = null;
    private images = new Map<string, { buf: Buffer; ext: "jpg" | "png" }>();
    /** called with the image key each time an image is served (the plugin redraws the vote panels) */
    onServed: ((key: string) => void) | null = null;
    readonly maxImages: number;
    port = 0;

    constructor(maxImages = 60) {
        this.maxImages = maxImages;
    }

    get running(): boolean {
        return this.server !== null;
    }

    async start(port: number, host = "0.0.0.0"): Promise<number> {
        if (this.server) return this.port;
        const server = http.createServer((req, res) => this.handle(req, res));
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(port, host, () => {
                server.off("error", reject);
                resolve();
            });
        });
        server.on("error", () => {});
        this.server = server;
        const addr = server.address();
        this.port = typeof addr === "object" && addr ? addr.port : port;
        return this.port;
    }

    async stop() {
        const server = this.server;
        this.server = null;
        if (!server) return;
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    /** Stores an image under `key` and returns the path to request ("trackchoice/<key>.<ext>"), or null if the format is unusable. */
    register(key: string, buf: Buffer): string | null {
        const fmt = detectFormat(buf);
        if (fmt === "unsupported" || !/^[a-z0-9_]+$/.test(key)) return null;
        this.images.delete(key);
        this.images.set(key, { buf, ext: fmt });
        while (this.images.size > this.maxImages) {
            const oldest = this.images.keys().next().value as string;
            this.images.delete(oldest);
        }
        return `trackchoice/${key}.${fmt}`;
    }

    has(key: string): boolean {
        return this.images.has(key);
    }

    private handle(req: http.IncomingMessage, res: http.ServerResponse) {
        const m = (req.url ?? "").split("?")[0].match(PATH_RE);
        const img = m ? this.images.get(m[1]) : undefined;
        if (req.method !== "GET" && req.method !== "HEAD") {
            res.writeHead(405).end();
            return;
        }
        if (!m || !img || img.ext !== m[2]) {
            res.writeHead(404, { "Content-Type": "text/plain" }).end("not found");
            return;
        }
        res.writeHead(200, {
            "Content-Type": MIME[img.ext],
            "Content-Length": img.buf.length,
            "Cache-Control": "public, max-age=86400",
        });
        res.end(req.method === "HEAD" ? undefined : img.buf);
        if (req.method === "GET" && m) {
            try {
                this.onServed?.(m[1]);
            } catch {
                // a listener must never break serving
            }
        }
    }
}
