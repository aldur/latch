// Copyright 2017 The ChromiumOS Authors
// Adapted from ChromiumOS Secure Shell. See lib/LICENSE.
import { Card } from "../lib/piv.js"

type API = GoogleSmartCard.PcscLiteClient.API

async function call<T extends unknown[]>(request: PcscResult<T>): Promise<T> {
    const reply = await request
    return new Promise((resolve, reject) => {
        reply.get((...values) => { resolve(values) }, code => {
            reject(Error("PC/SC error 0x" + (code >>> 0).toString(16)))
        })
    })
}

// Hold the exclusive handle only for this list or signature request.
export async function withCard<T>(operation: AbortController, run: (card: Card) => Promise<T>) {
    const { PcscLiteClient: client, PcscLiteCommon } = GoogleSmartCard
    const channel = new client.Context("GSC 384", PcscLiteCommon.Constants.SERVER_OFFICIAL_APP_ID)
    const { signal } = operation
    let finished = false
    const dispose = () => { channel.dispose() }
    const timer = setTimeout(dispose, 75000)
    try {
        signal.throwIfAborted()
        const api = await new Promise<API>((resolve, reject) => {
            channel.addOnInitializedCallback(resolve)
            channel.addOnDisposeCallback(() => {
                if (finished) return
                const error = Error("Check Smart Card Connector and its permissions.")
                reject(error)
                operation.abort(error)
            })
            channel.initialize()
        })
        signal.throwIfAborted()
        const A = client.API
        const [context] = await call(api.SCardEstablishContext(A.SCARD_SCOPE_SYSTEM, null, null))
        try {
            const [readers] = await call(api.SCardListReaders(context, null))
            if (readers.length !== 1) throw Error("Connect one PIV reader.")
            signal.throwIfAborted()
            const [handle] = await call(api.SCardConnect(context, readers[0], A.SCARD_SHARE_EXCLUSIVE, A.SCARD_PROTOCOL_T1))
            try {
                const card = new Card(readers[0], signal, async command => {
                    try {
                        const [, response] = await call(api.SCardTransmit(handle, A.SCARD_PCI_T1, command))
                        return new Uint8Array(response)
                    } catch (error) {
                        operation.abort(error)
                        throw error
                    }
                })
                await card.select()
                return await run(card)
            } finally {
                await call(api.SCardDisconnect(handle, A.SCARD_RESET_CARD))
            }
        } finally {
            await call(api.SCardReleaseContext(context))
        }
    } finally {
        finished = true
        clearTimeout(timer)
        dispose()
    }
}
