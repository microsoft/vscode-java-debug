// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

import * as net from "net";
import { DebugAdapter, DebugProtocolMessage, Event, EventEmitter } from "vscode";
import * as telemetryWrapper from "vscode-extension-telemetry-wrapper";

const AUTH_HEADER_PREFIX = "JavaDebug-Auth: ";
const TWO_CRLF = "\r\n\r\n";
const TWO_CRLF_BYTES = 4;
const MAX_HEADER_BYTES = 8 * 1024;
const MAX_CONTENT_BYTES = 32 * 1024 * 1024;
const CONTENT_LENGTH_PATTERN = /Content-Length:\s*(\d+)/i;
const ERROR_CODE_PATTERN = /^[A-Za-z0-9_]{1,64}$/;

export type DapAuthHandshakeOutcome = "success" | "failure" | "cancelled";
export type DapAuthHandshakeFailureReason =
    | "closed_before_first_response"
    | "socket_error"
    | "frame_error"
    | "disposed_before_first_response";

function sanitizeErrorCode(code: unknown): string | undefined {
    if (typeof code !== "string" || code.length === 0) {
        return undefined;
    }
    return ERROR_CODE_PATTERN.test(code) ? code : "UNKNOWN";
}

interface IDapEnvelope {
    seq?: number;
    type?: string;
    command?: string;
    event?: string;
    request_seq?: number;
}

export function normalizeLoopbackHost(host: string = "127.0.0.1"): string {
    const trimmed = host.trim();
    if (trimmed === "127.0.0.1") {
        return "127.0.0.1";
    }
    if (trimmed === "::1" || trimmed === "[::1]" || trimmed === "0:0:0:0:0:0:0:1") {
        return "::1";
    }
    throw new Error(`Invalid non-loopback debug server host: ${host}`);
}

export class AuthenticatedSocketDebugAdapter implements DebugAdapter {
    public readonly onDidSendMessage: Event<DebugProtocolMessage>;

    private readonly sendMessageEmitter = new EventEmitter<DebugProtocolMessage>();
    private readonly host: string;
    private readonly port: number;
    private readonly authToken: string;
    private readonly inFlightRequests = new Map<number, string>();
    private readonly connectStartHrTime: [number, number];

    private socket: net.Socket | undefined;
    private connected: boolean = false;
    private socketClosed: boolean = false;
    private disposed: boolean = false;
    private terminatedEmitted: boolean = false;
    private handshakeTelemetryReported: boolean = false;
    private handshakeFailureReason: DapAuthHandshakeFailureReason | undefined;
    private handshakeErrorCode: string | undefined;
    private lastSocketError: Error | undefined;
    private pendingOutbound: Buffer[] = [];
    private readChunks: Buffer[] = [];
    private bufferedBytes: number = 0;
    private contentLength: number = -1;
    private syntheticSeq: number = 1000000;

    public constructor(port: number, authToken: string, host: string = "127.0.0.1") {
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error(`Invalid debug server port: ${port}`);
        }
        if (!authToken || /[\r\n]/.test(authToken)) {
            throw new Error("Invalid debug session authentication token.");
        }

        this.port = port;
        this.authToken = authToken;
        this.host = normalizeLoopbackHost(host);
        this.onDidSendMessage = this.sendMessageEmitter.event;
        this.connectStartHrTime = process.hrtime();
        this.connect();
    }

    public handleMessage(message: DebugProtocolMessage): void {
        if (this.disposed) {
            return;
        }

        const envelope = message as unknown as IDapEnvelope;
        if (this.socketClosed || (this.socket && this.socket.destroyed)) {
            if (envelope && envelope.type === "request" && typeof envelope.seq === "number" && typeof envelope.command === "string") {
                const errorResponse = {
                    seq: this.syntheticSeq++,
                    type: "response",
                    request_seq: envelope.seq,
                    success: false,
                    command: envelope.command,
                    message: this.getSocketClosedReason(),
                };
                this.sendMessageEmitter.fire(errorResponse as unknown as DebugProtocolMessage);
            }
            return;
        }

        if (envelope && envelope.type === "request" && typeof envelope.seq === "number" && typeof envelope.command === "string") {
            this.inFlightRequests.set(envelope.seq, envelope.command);
        }

        const jsonBytes = Buffer.from(JSON.stringify(message), "utf8");
        const headerBytes = Buffer.from(`Content-Length: ${jsonBytes.length}${TWO_CRLF}`, "ascii");
        const frame = Buffer.concat([headerBytes, jsonBytes]);

        if (this.connected && this.socket && !this.socket.destroyed) {
            this.socket.write(frame);
        } else {
            this.pendingOutbound.push(frame);
        }
    }

    public dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        if (!this.handshakeTelemetryReported) {
            if (this.handshakeFailureReason) {
                this.reportHandshakeOutcome("failure", this.handshakeFailureReason);
            } else {
                this.reportHandshakeOutcome("cancelled", "disposed_before_first_response");
            }
        }
        this.pendingOutbound = [];
        this.inFlightRequests.clear();
        this.readChunks = [];
        this.bufferedBytes = 0;
        if (this.socket) {
            this.socket.destroy();
            this.socket = undefined;
        }
        this.sendMessageEmitter.dispose();
    }

    private connect(): void {
        const socket = net.createConnection({
            host: this.host,
            port: this.port,
        });
        this.socket = socket;

        socket.on("connect", () => {
            if (this.disposed) {
                socket.destroy();
                return;
            }
            socket.setNoDelay(true);
            const handshake = Buffer.from(`${AUTH_HEADER_PREFIX}${this.authToken}${TWO_CRLF}`, "ascii");
            socket.write(handshake);
            this.connected = true;
            for (const frame of this.pendingOutbound) {
                socket.write(frame);
            }
            this.pendingOutbound = [];
        });

        socket.on("data", (chunk: Buffer) => {
            this.handleData(chunk);
        });

        socket.on("error", (err: NodeJS.ErrnoException) => {
            this.lastSocketError = err;
            if (!this.handshakeFailureReason) {
                this.handshakeFailureReason = "socket_error";
            }
            if (!this.handshakeErrorCode) {
                this.handshakeErrorCode = sanitizeErrorCode(err && err.code);
            }
        });

        socket.on("close", () => {
            this.connected = false;
            this.socketClosed = true;
            this.pendingOutbound = [];
            if (!this.disposed) {
                this.reportHandshakeOutcome("failure", this.handshakeFailureReason || "closed_before_first_response");
                this.failPendingRequestsAndTerminate();
            }
        });
    }

    private handleData(chunk: Buffer): void {
        if (this.disposed || chunk.length === 0) {
            return;
        }

        this.readChunks.push(chunk);
        this.bufferedBytes += chunk.length;

        while (!this.disposed) {
            if (this.contentLength >= 0) {
                if (this.bufferedBytes < this.contentLength) {
                    break;
                }

                const bodyBytes = this.consumeBytes(this.contentLength);
                this.contentLength = -1;

                try {
                    const parsed = JSON.parse(bodyBytes.toString("utf8")) as IDapEnvelope;
                    if (parsed && parsed.type === "response" && typeof parsed.request_seq === "number") {
                        this.inFlightRequests.delete(parsed.request_seq);
                        this.reportHandshakeOutcome("success");
                    } else if (parsed && parsed.type === "event" && parsed.event === "terminated") {
                        this.terminatedEmitted = true;
                    }
                    this.sendMessageEmitter.fire(parsed as unknown as DebugProtocolMessage);
                } catch (_err) {
                    this.failWithFrameError("Debug adapter response contained invalid JSON.");
                    break;
                }
                continue;
            }

            if (this.bufferedBytes === 0) {
                break;
            }

            const headerWindow = this.peekPrefix(MAX_HEADER_BYTES + TWO_CRLF_BYTES);
            const headerEnd = headerWindow.indexOf(TWO_CRLF);
            if (headerEnd === -1) {
                if (this.bufferedBytes > MAX_HEADER_BYTES) {
                    this.failWithFrameError("Debug adapter response header exceeded maximum length.");
                }
                break;
            }

            if (headerEnd + TWO_CRLF_BYTES > MAX_HEADER_BYTES) {
                this.failWithFrameError("Debug adapter response header exceeded maximum length.");
                break;
            }

            const headerBytes = this.consumeBytes(headerEnd + TWO_CRLF_BYTES);
            const header = headerBytes.subarray(0, headerEnd).toString("ascii");

            const match = CONTENT_LENGTH_PATTERN.exec(header);
            if (!match) {
                this.failWithFrameError("Debug adapter response missing Content-Length header.");
                break;
            }

            const parsedLength = Number.parseInt(match[1], 10);
            if (!Number.isSafeInteger(parsedLength) || parsedLength < 0 || parsedLength > MAX_CONTENT_BYTES) {
                this.failWithFrameError(`Debug adapter Content-Length out of bounds: ${match[1]}`);
                break;
            }

            this.contentLength = parsedLength;
        }
    }

    private failWithFrameError(errorMessage: string): void {
        if (!this.handshakeFailureReason) {
            this.handshakeFailureReason = "frame_error";
        }
        this.lastSocketError = new Error(errorMessage);
        if (this.socket) {
            this.socket.destroy();
        }
    }

    private reportHandshakeOutcome(outcome: DapAuthHandshakeOutcome, reason?: DapAuthHandshakeFailureReason): void {
        if (this.handshakeTelemetryReported) {
            return;
        }
        this.handshakeTelemetryReported = true;
        const elapsed = process.hrtime(this.connectStartHrTime);
        const durationMs = Math.max(0, Math.round(elapsed[0] * 1000 + elapsed[1] / 1e6));
        const properties: { [key: string]: string } = {
            operationName: "dapAuthHandshake",
            outcome,
        };
        if (reason) {
            properties.reason = reason;
        }
        if (outcome === "failure" && reason === "socket_error" && this.handshakeErrorCode) {
            properties.errorCode = this.handshakeErrorCode;
        }
        try {
            telemetryWrapper.sendInfo("", properties, { durationMs });
        } catch (_err) {
            // Telemetry must never interfere with debug adapter execution.
        }
    }

    private peekPrefix(maxBytes: number): Buffer {
        const targetLength = Math.min(this.bufferedBytes, maxBytes);
        if (targetLength === 0) {
            return Buffer.alloc(0);
        }
        const first = this.readChunks[0];
        if (first.length >= targetLength) {
            return first.subarray(0, targetLength);
        }
        const out = Buffer.allocUnsafe(targetLength);
        let offset = 0;
        for (const piece of this.readChunks) {
            const toCopy = Math.min(piece.length, targetLength - offset);
            piece.copy(out, offset, 0, toCopy);
            offset += toCopy;
            if (offset >= targetLength) {
                break;
            }
        }
        return out;
    }

    private consumeBytes(length: number): Buffer {
        if (length === 0) {
            return Buffer.alloc(0);
        }
        const first = this.readChunks[0];
        if (first.length === length) {
            this.readChunks.shift();
            this.bufferedBytes -= length;
            return first;
        }
        if (first.length > length) {
            const slice = first.subarray(0, length);
            this.readChunks[0] = first.subarray(length);
            this.bufferedBytes -= length;
            return slice;
        }
        const result = Buffer.allocUnsafe(length);
        let offset = 0;
        while (offset < length) {
            const head = this.readChunks[0];
            const toCopy = Math.min(head.length, length - offset);
            head.copy(result, offset, 0, toCopy);
            if (toCopy === head.length) {
                this.readChunks.shift();
            } else {
                this.readChunks[0] = head.subarray(toCopy);
            }
            offset += toCopy;
        }
        this.bufferedBytes -= length;
        return result;
    }

    private getSocketClosedReason(): string {
        return this.lastSocketError
            ? `Debug adapter socket closed: ${this.lastSocketError.message}`
            : "Debug adapter socket closed unexpectedly.";
    }

    private failPendingRequestsAndTerminate(): void {
        const reason = this.getSocketClosedReason();

        const pendingEntries = Array.from(this.inFlightRequests.entries());
        this.inFlightRequests.clear();
        for (const [requestSeq, command] of pendingEntries) {
            const errorResponse = {
                seq: this.syntheticSeq++,
                type: "response",
                request_seq: requestSeq,
                success: false,
                command,
                message: reason,
            };
            this.sendMessageEmitter.fire(errorResponse as unknown as DebugProtocolMessage);
        }

        if (!this.terminatedEmitted) {
            this.terminatedEmitted = true;
            const terminatedEvent = {
                seq: this.syntheticSeq++,
                type: "event",
                event: "terminated",
            };
            this.sendMessageEmitter.fire(terminatedEvent as unknown as DebugProtocolMessage);
        }
    }
}
