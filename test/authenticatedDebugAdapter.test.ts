// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

import * as assert from "assert";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import {
    DebugAdapterInlineImplementation,
    DebugAdapterServer,
    DebugProtocolMessage,
} from "vscode";
import * as telemetryWrapper from "vscode-extension-telemetry-wrapper";

import { AuthenticatedSocketDebugAdapter } from "../src/authenticatedDebugAdapter";
import { JavaDebugAdapterDescriptorFactory } from "../src/javaDebugAdapterDescriptorFactory";
import * as languageServerPlugin from "../src/languageServerPlugin";
import * as utility from "../src/utility";

const VALID_TOKEN = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

function frameDapMessage(payload: object): Buffer {
    const bodyBytes = Buffer.from(JSON.stringify(payload), "utf8");
    const headerBytes = Buffer.from(`Content-Length: ${bodyBytes.length}\r\n\r\n`, "ascii");
    return Buffer.concat([headerBytes, bodyBytes]);
}

suite("AuthenticatedSocketDebugAdapter", () => {
    test("rejects invalid ports, non-loopback hosts, and CRLF-injected tokens", () => {
        assert.throws(() => new AuthenticatedSocketDebugAdapter(0, VALID_TOKEN));
        assert.throws(() => new AuthenticatedSocketDebugAdapter(70000, VALID_TOKEN));
        assert.throws(() => new AuthenticatedSocketDebugAdapter(12345, ""));
        assert.throws(() => new AuthenticatedSocketDebugAdapter(12345, "abc\r\nContent-Length: 2"));
        assert.throws(() => new AuthenticatedSocketDebugAdapter(12345, VALID_TOKEN, "0.0.0.0"));
        assert.throws(() => new AuthenticatedSocketDebugAdapter(12345, VALID_TOKEN, "192.168.1.20"));
        assert.throws(() => new AuthenticatedSocketDebugAdapter(12345, VALID_TOKEN, "remote.example.com"));
        assert.throws(() => new AuthenticatedSocketDebugAdapter(12345, VALID_TOKEN, "localhost"));
    });

    test("sends JavaDebug-Auth prelude before queued DAP frames and handles split UTF-8 responses", async () => {
        let receivedRaw = Buffer.alloc(0);
        const expectedHandshake = `JavaDebug-Auth: ${VALID_TOKEN}\r\n\r\n`;

        const server = net.createServer((socket) => {
            socket.on("data", (chunk: Buffer) => {
                receivedRaw = Buffer.concat([receivedRaw, chunk]);
                const rawText = receivedRaw.toString("utf8");
                if (rawText.startsWith(expectedHandshake) && rawText.includes("\"command\":\"initialize\"")) {
                    const responseFrame = frameDapMessage({
                        seq: 1,
                        type: "response",
                        request_seq: 1,
                        success: true,
                        command: "initialize",
                        body: {
                            greeting: "こんにちは🚀",
                        },
                    });
                    // Split across both the \r\n\r\n header terminator AND the middle of the 4-byte 🚀 UTF-8 sequence.
                    const headerSplit = responseFrame.indexOf("\r\n\r\n") + 2;
                    const emojiIndex = responseFrame.indexOf(Buffer.from("🚀", "utf8"));
                    assert.ok(emojiIndex > headerSplit, "Expected 4-byte emoji after header terminator");
                    const utf8Split = emojiIndex + 2;
                    socket.write(responseFrame.subarray(0, headerSplit));
                    setTimeout(() => {
                        socket.write(responseFrame.subarray(headerSplit, utf8Split));
                        setTimeout(() => {
                            socket.write(responseFrame.subarray(utf8Split));
                        }, 5);
                    }, 5);
                }
            });
        });

        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
        const port = (server.address() as net.AddressInfo).port;
        const adapter = new AuthenticatedSocketDebugAdapter(port, VALID_TOKEN, "127.0.0.1");

        try {
            const responsePromise = new Promise<any>((resolve) => {
                adapter.onDidSendMessage((msg: DebugProtocolMessage) => {
                    resolve(msg);
                });
            });

            // Queue message immediately before connect callback completes.
            adapter.handleMessage({
                seq: 1,
                type: "request",
                command: "initialize",
                arguments: { adapterID: "java" },
            } as unknown as DebugProtocolMessage);

            const response = await responsePromise;
            assert.strictEqual(response.type, "response");
            assert.strictEqual(response.success, true);
            assert.strictEqual(response.body.greeting, "こんにちは🚀");
            assert.ok(receivedRaw.toString("utf8").startsWith(expectedHandshake));
        } finally {
            adapter.dispose();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });

    test("fails pending requests and emits terminated when server rejects handshake and closes socket", async () => {
        const server = net.createServer((socket) => {
            socket.on("data", () => {
                socket.destroy();
            });
        });

        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
        const port = (server.address() as net.AddressInfo).port;
        const adapter = new AuthenticatedSocketDebugAdapter(port, VALID_TOKEN, "127.0.0.1");

        try {
            const receivedMessages: any[] = [];
            const terminatedPromise = new Promise<void>((resolve) => {
                adapter.onDidSendMessage((msg: DebugProtocolMessage) => {
                    const envelope = msg as any;
                    receivedMessages.push(envelope);
                    if (envelope.type === "event" && envelope.event === "terminated") {
                        resolve();
                    }
                });
            });

            adapter.handleMessage({
                seq: 7,
                type: "request",
                command: "initialize",
                arguments: {},
            } as unknown as DebugProtocolMessage);

            await terminatedPromise;
            const failedInit = receivedMessages.find((m) => m.type === "response" && m.request_seq === 7);
            assert.ok(failedInit, "Expected pending initialize request to receive a synthetic error response.");
            assert.strictEqual(failedInit.success, false);
            assert.strictEqual(failedInit.command, "initialize");

            // Subsequent teardown requests (e.g. disconnect) after socket closure must fail immediately rather than hang.
            const lateResponsePromise = new Promise<any>((resolve) => {
                adapter.onDidSendMessage((msg: DebugProtocolMessage) => {
                    resolve(msg);
                });
            });
            adapter.handleMessage({
                seq: 8,
                type: "request",
                command: "disconnect",
                arguments: {},
            } as unknown as DebugProtocolMessage);
            const lateResponse = await lateResponsePromise;
            assert.strictEqual(lateResponse.type, "response");
            assert.strictEqual(lateResponse.request_seq, 8);
            assert.strictEqual(lateResponse.success, false);
            assert.strictEqual(lateResponse.command, "disconnect");
        } finally {
            adapter.dispose();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });

    test("rejects oversized response headers even when header terminator arrives in a single chunk", async () => {
        const server = net.createServer((socket) => {
            socket.once("data", () => {
                const body = JSON.stringify({
                    seq: 1,
                    type: "response",
                    request_seq: 1,
                    success: true,
                    command: "initialize",
                });
                const padding = "X-Pad: " + "a".repeat(9000) + "\r\n";
                const oversizedFrame = Buffer.from(`${padding}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`, "utf8");
                socket.write(oversizedFrame);
            });
        });

        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
        const port = (server.address() as net.AddressInfo).port;
        const adapter = new AuthenticatedSocketDebugAdapter(port, VALID_TOKEN, "127.0.0.1");

        try {
            const receivedMessages: any[] = [];
            const terminatedPromise = new Promise<void>((resolve) => {
                adapter.onDidSendMessage((msg: DebugProtocolMessage) => {
                    const envelope = msg as any;
                    receivedMessages.push(envelope);
                    if (envelope.type === "event" && envelope.event === "terminated") {
                        resolve();
                    }
                });
            });

            adapter.handleMessage({
                seq: 1,
                type: "request",
                command: "initialize",
                arguments: {},
            } as unknown as DebugProtocolMessage);

            await terminatedPromise;
            const resp = receivedMessages.find((m) => m.type === "response" && m.request_seq === 1);
            assert.ok(resp);
            assert.strictEqual(resp.success, false);
            assert.ok(String(resp.message).includes("exceeded maximum length"));
        } finally {
            adapter.dispose();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });

    test("JavaDebugAdapterDescriptorFactory returns inline authenticated adapter for protocol v2 and loopback server for legacy port", async () => {
        const server = net.createServer((socket) => socket.destroy());
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
        const port = (server.address() as net.AddressInfo).port;

        const origStart = languageServerPlugin.startDebugSession;
        const origShowErr = utility.showErrorMessageWithTroubleshooting;
        let reportedError: any;

        try {
            (languageServerPlugin as any).startDebugSession = async () => ({
                protocolVersion: 2,
                host: "127.0.0.1",
                port,
                authToken: VALID_TOKEN,
            });
            (utility as any).showErrorMessageWithTroubleshooting = (msg: any) => {
                reportedError = msg;
            };

            const factory = new JavaDebugAdapterDescriptorFactory();
            const v2Descriptor = await factory.createDebugAdapterDescriptor({} as any, {} as any);
            assert.ok(v2Descriptor instanceof DebugAdapterInlineImplementation);
            ((v2Descriptor as any).implementation as AuthenticatedSocketDebugAdapter).dispose();

            (languageServerPlugin as any).startDebugSession = async () => port;
            const legacyDescriptor = await factory.createDebugAdapterDescriptor({} as any, {} as any);
            assert.ok(legacyDescriptor instanceof DebugAdapterServer);
            assert.strictEqual((legacyDescriptor as DebugAdapterServer).port, port);
            assert.strictEqual((legacyDescriptor as DebugAdapterServer).host, "127.0.0.1");

            (languageServerPlugin as any).startDebugSession = async () => ({
                protocolVersion: 2,
                host: "10.0.0.8",
                port,
                authToken: VALID_TOKEN,
            });
            reportedError = undefined;
            const nonLoopbackDescriptor = await factory.createDebugAdapterDescriptor({} as any, {} as any);
            assert.strictEqual(nonLoopbackDescriptor, undefined);
            assert.ok(reportedError, "Expected non-loopback descriptor host to be rejected.");

            (languageServerPlugin as any).startDebugSession = async () => ({ invalid: true });
            reportedError = undefined;
            const invalidDescriptor = await factory.createDebugAdapterDescriptor({} as any, {} as any);
            assert.strictEqual(invalidDescriptor, undefined);
            assert.ok(reportedError);
        } finally {
            (languageServerPlugin as any).startDebugSession = origStart;
            (utility as any).showErrorMessageWithTroubleshooting = origShowErr;
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });

    test("jdwp-wrapper.js captures real JVM loopback JDWP port and writes 127.0.0.1 endpoint file", function() {
        this.timeout(15000);
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "jdwp-wrapper-test-"));
        const endpointFile = path.join(tempDir, "endpoint.txt");
        const wrapperScript = path.resolve(__dirname, "../../bundled/scripts/noConfigScripts/jdwp-wrapper.js");

        try {
            const result = spawnSync(process.execPath, [wrapperScript, "-version"], {
                env: {
                    ...process.env,
                    JAVA_TOOL_OPTIONS: "-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:0",
                    VSCODE_JDWP_ADAPTER_ENDPOINTS: endpointFile,
                },
                encoding: "utf8",
                timeout: 15000,
            });

            assert.strictEqual(result.status, 0, `jdwp-wrapper failed: ${result.stderr}`);
            assert.ok(fs.existsSync(endpointFile), "Expected jdwp-wrapper.js to create endpoint.txt");
            const endpointJson = JSON.parse(fs.readFileSync(endpointFile, "utf8"));
            assert.strictEqual(endpointJson.client.host, "127.0.0.1");
            assert.strictEqual(typeof endpointJson.client.port, "number");
            assert.ok(endpointJson.client.port > 0 && endpointJson.client.port <= 65535);
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

    test("emits a single dapAuthHandshake success event with durationMs and no token or payload", async () => {
        const recorded: { operationId: string; properties: any; measurements: any }[] = [];
        const origSendInfo = telemetryWrapper.sendInfo;
        (telemetryWrapper as any).sendInfo = (operationId: string, properties: any, measurements?: any) => {
            recorded.push({ operationId, properties, measurements });
        };

        const server = net.createServer((socket) => {
            let buf = "";
            socket.on("data", (chunk: Buffer) => {
                buf += chunk.toString("utf8");
                if (buf.includes("\"command\":\"initialize\"")) {
                    buf = "";
                    socket.write(frameDapMessage({
                        seq: 1,
                        type: "response",
                        request_seq: 1,
                        success: true,
                        command: "initialize",
                    }));
                    socket.write(frameDapMessage({
                        seq: 2,
                        type: "response",
                        request_seq: 2,
                        success: true,
                        command: "configurationDone",
                    }));
                }
            });
        });

        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
        const port = (server.address() as net.AddressInfo).port;
        const adapter = new AuthenticatedSocketDebugAdapter(port, VALID_TOKEN, "127.0.0.1");

        try {
            let responsesSeen = 0;
            const bothResponses = new Promise<void>((resolve) => {
                adapter.onDidSendMessage((msg: DebugProtocolMessage) => {
                    if ((msg as any).type === "response") {
                        responsesSeen++;
                        if (responsesSeen === 2) {
                            resolve();
                        }
                    }
                });
            });
            adapter.handleMessage({
                seq: 1,
                type: "request",
                command: "initialize",
                arguments: {},
            } as unknown as DebugProtocolMessage);
            await bothResponses;

            // Dispose after success must not emit a duplicate telemetry event.
            adapter.dispose();

            const handshakeEvents = recorded.filter((e) => e.properties && e.properties.operationName === "dapAuthHandshake");
            assert.strictEqual(handshakeEvents.length, 1);
            assert.strictEqual(handshakeEvents[0].properties.outcome, "success");
            assert.strictEqual(handshakeEvents[0].properties.reason, undefined);
            assert.strictEqual(handshakeEvents[0].properties.errorCode, undefined);
            assert.strictEqual(typeof handshakeEvents[0].measurements.durationMs, "number");
            assert.ok(handshakeEvents[0].measurements.durationMs >= 0);
            const serialized = JSON.stringify(handshakeEvents[0]);
            assert.ok(!serialized.includes(VALID_TOKEN), "Telemetry must not contain auth token.");
        } finally {
            adapter.dispose();
            (telemetryWrapper as any).sendInfo = origSendInfo;
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });

    test("emits a single dapAuthHandshake failure event for closed_before_first_response, socket_error, and frame_error", async () => {
        const recorded: { operationId: string; properties: any; measurements: any }[] = [];
        const origSendInfo = telemetryWrapper.sendInfo;
        (telemetryWrapper as any).sendInfo = (operationId: string, properties: any, measurements?: any) => {
            recorded.push({ operationId, properties, measurements });
        };

        try {
            // 1. Clean FIN before first response -> closed_before_first_response.
            const finServer = net.createServer((socket) => {
                socket.resume();
                socket.end();
            });
            await new Promise<void>((resolve) => finServer.listen(0, "127.0.0.1", () => resolve()));
            const finPort = (finServer.address() as net.AddressInfo).port;
            const finAdapter = new AuthenticatedSocketDebugAdapter(finPort, VALID_TOKEN, "127.0.0.1");
            try {
                await new Promise<void>((resolve) => {
                    finAdapter.onDidSendMessage((msg: DebugProtocolMessage) => {
                        if ((msg as any).type === "event" && (msg as any).event === "terminated") {
                            resolve();
                        }
                    });
                });
            } finally {
                finAdapter.dispose();
                await new Promise<void>((resolve) => finServer.close(() => resolve()));
            }
            let events = recorded.filter((e) => e.properties && e.properties.operationName === "dapAuthHandshake");
            assert.strictEqual(events.length, 1);
            assert.strictEqual(events[0].properties.outcome, "failure");
            assert.strictEqual(events[0].properties.reason, "closed_before_first_response");
            assert.strictEqual(typeof events[0].measurements.durationMs, "number");

            // 2. Connection refused -> socket_error + ECONNREFUSED.
            recorded.length = 0;
            const closedServer = net.createServer();
            await new Promise<void>((resolve) => closedServer.listen(0, "127.0.0.1", () => resolve()));
            const refusedPort = (closedServer.address() as net.AddressInfo).port;
            await new Promise<void>((resolve) => closedServer.close(() => resolve()));

            const refusedAdapter = new AuthenticatedSocketDebugAdapter(refusedPort, VALID_TOKEN, "127.0.0.1");
            try {
                await new Promise<void>((resolve) => {
                    refusedAdapter.onDidSendMessage((msg: DebugProtocolMessage) => {
                        if ((msg as any).type === "event" && (msg as any).event === "terminated") {
                            resolve();
                        }
                    });
                });
            } finally {
                refusedAdapter.dispose();
            }
            events = recorded.filter((e) => e.properties && e.properties.operationName === "dapAuthHandshake");
            assert.strictEqual(events.length, 1);
            assert.strictEqual(events[0].properties.outcome, "failure");
            assert.strictEqual(events[0].properties.reason, "socket_error");
            assert.strictEqual(events[0].properties.errorCode, "ECONNREFUSED");
            assert.strictEqual(typeof events[0].measurements.durationMs, "number");

            // 3. Invalid JSON frame before first response -> frame_error.
            recorded.length = 0;
            const badFrameServer = net.createServer((socket) => {
                socket.once("data", () => {
                    const invalidJson = "{not-valid-json";
                    socket.write(Buffer.from(`Content-Length: ${Buffer.byteLength(invalidJson)}\r\n\r\n${invalidJson}`, "utf8"));
                });
            });
            await new Promise<void>((resolve) => badFrameServer.listen(0, "127.0.0.1", () => resolve()));
            const badFramePort = (badFrameServer.address() as net.AddressInfo).port;
            const badFrameAdapter = new AuthenticatedSocketDebugAdapter(badFramePort, VALID_TOKEN, "127.0.0.1");
            try {
                await new Promise<void>((resolve) => {
                    badFrameAdapter.onDidSendMessage((msg: DebugProtocolMessage) => {
                        if ((msg as any).type === "event" && (msg as any).event === "terminated") {
                            resolve();
                        }
                    });
                });
            } finally {
                badFrameAdapter.dispose();
                await new Promise<void>((resolve) => badFrameServer.close(() => resolve()));
            }
            events = recorded.filter((e) => e.properties && e.properties.operationName === "dapAuthHandshake");
            assert.strictEqual(events.length, 1);
            assert.strictEqual(events[0].properties.outcome, "failure");
            assert.strictEqual(events[0].properties.reason, "frame_error");
            assert.strictEqual(typeof events[0].measurements.durationMs, "number");
        } finally {
            (telemetryWrapper as any).sendInfo = origSendInfo;
        }
    });

    test("JavaDebugAdapterDescriptorFactory records v2 and v1_legacy_fallback protocol telemetry", async () => {
        const server = net.createServer((socket) => socket.destroy());
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
        const port = (server.address() as net.AddressInfo).port;

        const origStart = languageServerPlugin.startDebugSession;
        const origShowErr = utility.showErrorMessageWithTroubleshooting;
        const origSendInfo = telemetryWrapper.sendInfo;
        const protocolEvents: string[] = [];

        try {
            (utility as any).showErrorMessageWithTroubleshooting = () => { /* noop */ };
            (telemetryWrapper as any).sendInfo = (_operationId: string, properties: any) => {
                if (properties && properties.operationName === "dapSessionProtocol") {
                    protocolEvents.push(properties.protocol);
                }
            };

            const factory = new JavaDebugAdapterDescriptorFactory();

            (languageServerPlugin as any).startDebugSession = async () => ({
                protocolVersion: 2,
                host: "127.0.0.1",
                port,
                authToken: VALID_TOKEN,
            });
            const v2Descriptor = await factory.createDebugAdapterDescriptor({} as any, {} as any);
            assert.ok(v2Descriptor instanceof DebugAdapterInlineImplementation);
            ((v2Descriptor as any).implementation as AuthenticatedSocketDebugAdapter).dispose();

            (languageServerPlugin as any).startDebugSession = async () => port;
            const legacyDescriptor = await factory.createDebugAdapterDescriptor({} as any, {} as any);
            assert.ok(legacyDescriptor instanceof DebugAdapterServer);

            // Rejected non-loopback descriptor must not record a protocol usage event.
            (languageServerPlugin as any).startDebugSession = async () => ({
                protocolVersion: 2,
                host: "10.0.0.8",
                port,
                authToken: VALID_TOKEN,
            });
            const rejectedDescriptor = await factory.createDebugAdapterDescriptor({} as any, {} as any);
            assert.strictEqual(rejectedDescriptor, undefined);

            assert.deepStrictEqual(protocolEvents, ["v2", "v1_legacy_fallback"]);
        } finally {
            (languageServerPlugin as any).startDebugSession = origStart;
            (utility as any).showErrorMessageWithTroubleshooting = origShowErr;
            (telemetryWrapper as any).sendInfo = origSendInfo;
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });
});
