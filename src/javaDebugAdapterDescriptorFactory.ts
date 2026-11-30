// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

import {
    DebugAdapterDescriptor,
    DebugAdapterDescriptorFactory,
    DebugAdapterExecutable,
    DebugAdapterInlineImplementation,
    DebugAdapterServer,
    DebugSession,
} from "vscode";
import { AuthenticatedSocketDebugAdapter, normalizeLoopbackHost } from "./authenticatedDebugAdapter";
import { Type } from "./javaLogger";
import { IDebugSessionDescriptor, startDebugSession } from "./languageServerPlugin";
import { convertErrorToMessage, showErrorMessageWithTroubleshooting } from "./utility";

export class JavaDebugAdapterDescriptorFactory implements DebugAdapterDescriptorFactory {
    public async createDebugAdapterDescriptor(_session: DebugSession,
                                              _executable: DebugAdapterExecutable): Promise<DebugAdapterDescriptor | undefined> {
        let error: Error | undefined;
        try {
            const sessionDescriptor = await startDebugSession();
            if (isAuthenticatedSessionDescriptor(sessionDescriptor)) {
                const host = normalizeLoopbackHost(sessionDescriptor.host || "127.0.0.1");
                return new DebugAdapterInlineImplementation(
                    new AuthenticatedSocketDebugAdapter(sessionDescriptor.port, sessionDescriptor.authToken, host));
            } else if (typeof sessionDescriptor === "number" && sessionDescriptor > 0) {
                return new DebugAdapterServer(sessionDescriptor, "127.0.0.1");
            } else {
                // Information for diagnostic:
                // tslint:disable-next-line:no-console
                console.log("Cannot find a port for debugging session");
            }
        } catch (err) {
            error = err;
        }

        const message = error ? convertErrorToMessage(error) : {
            type: Type.EXCEPTION,
            message: "Failed to start debug server.",
        };
        showErrorMessageWithTroubleshooting(message);
        return undefined;
    }
}

function isAuthenticatedSessionDescriptor(value: unknown): value is IDebugSessionDescriptor {
    if (typeof value !== "object" || value === null) {
        return false;
    }
    const candidate = value as Partial<IDebugSessionDescriptor>;
    return typeof candidate.port === "number"
        && candidate.port > 0
        && typeof candidate.authToken === "string"
        && candidate.authToken.length > 0;
}
