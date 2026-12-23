// Copyright 2017 The ChromiumOS Authors
// Adapted from ChromiumOS Secure Shell. See lib/LICENSE.

type API = GoogleSmartCard.PcscLiteClient.API

async function call<T extends unknown[]>(request: PcscResult<T>): Promise<T> {
    const reply = await request
    return new Promise((resolve, reject) => {
        reply.get((...values) => { resolve(values) }, code => {
            reject(Error("PC/SC error 0x" + (code >>> 0).toString(16)))
        })
    })
}

export class Connector {
    private channel?: GoogleSmartCard.PcscLiteClient.Context
    private api?: Promise<API>

    close() {
        const channel = this.channel
        this.channel = this.api = undefined
        channel?.dispose()
    }

    private open(disconnected: () => void) {
        const { PcscLiteClient, PcscLiteCommon } = GoogleSmartCard
        const channel = this.channel = new PcscLiteClient.Context("GSC 384", PcscLiteCommon.Constants.SERVER_OFFICIAL_APP_ID)
        return new Promise<API>((resolve, reject) => {
            channel.addOnInitializedCallback(resolve)
            channel.addOnDisposeCallback(() => {
                if (this.channel === channel) disconnected()
                reject(Error("Check Smart Card Connector and its permissions."))
            })
            channel.initialize()
        })
    }

    async run(name: string, args: [number, string | number | Uint8Array], disconnected: () => void) {
        const A = GoogleSmartCard.PcscLiteClient.API
        const api = await (this.api ??= this.open(disconnected))
        const [id, value] = args
        switch (name) {
            case "context": return (await call(api.SCardEstablishContext(A.SCARD_SCOPE_SYSTEM, null, null)))[0]
            case "readers": {
                const [readers] = await call(api.SCardListReaders(id, null))
                if (readers.length !== 1) throw Error("Connect one PIV reader.")
                return readers
            }
            case "connect": return (await call(api.SCardConnect(id, String(value), A.SCARD_SHARE_SHARED, A.SCARD_PROTOCOL_T1)))[0]
            case "begin":
                await call(api.SCardBeginTransaction(id))
                break
            case "end":
                await call(api.SCardEndTransaction(id, A.SCARD_LEAVE_CARD))
                break
            case "transmit": {
                if (!(value instanceof Uint8Array)) throw Error("Invalid command.")
                try {
                    const [, reply] = await call(api.SCardTransmit(id, A.SCARD_PCI_T1, Array.from(value)))
                    const bytes = new Uint8Array(reply)
                    if (bytes.length > 258) throw Error("Invalid card reply.")
                    return bytes
                } finally {
                    value.fill(0)
                }
            }
            case "disconnect": {
                const disposition = [A.SCARD_LEAVE_CARD, A.SCARD_RESET_CARD, A.SCARD_UNPOWER_CARD][Number(value)]
                await call(api.SCardDisconnect(id, disposition))
                break
            }
            case "release":
                await call(api.SCardReleaseContext(id))
                break
            default: throw Error("Unknown card request.")
        }
        return true
    }
}
