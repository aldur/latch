// Copyright 2017 The ChromiumOS Authors
// Adapted from ChromiumOS Secure Shell. See extension/LICENSE.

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

    private readonly disconnected: () => void

    constructor(disconnected: () => void) {
        this.disconnected = disconnected
    }

    close() {
        const channel = this.channel
        this.channel = undefined
        this.api = undefined
        channel?.dispose()
    }

    private open() {
        const { PcscLiteClient, PcscLiteCommon } = GoogleSmartCard
        const channel = new PcscLiteClient.Context("Latch", PcscLiteCommon.Constants.SERVER_OFFICIAL_APP_ID)
        this.channel = channel
        return new Promise<API>((resolve, reject) => {
            channel.addOnInitializedCallback(resolve)
            channel.addOnDisposeCallback(() => {
                if (this.channel === channel) this.disconnected()
                reject(Error("Check Smart Card Connector and its permissions."))
            })
            channel.initialize()
        })
    }

    async run(name: string, args: [number, string | number | Uint8Array]) {
        const A = GoogleSmartCard.PcscLiteClient.API
        const api = await (this.api ??= this.open())
        const [id, value] = args
        switch (name) {
            case "context": return (await call(api.SCardEstablishContext(A.SCARD_SCOPE_SYSTEM, null, null)))[0]
            case "reader": {
                const [readers] = await call(api.SCardListReaders(id, null))
                const candidates = readers.length > 1 ? readers.filter(name => /yubikey/i.test(name)) : readers
                if (candidates.length !== 1) throw Error("Connect one YubiKey.")
                return candidates[0]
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
                const command = Array.from(value)
                try {
                    const [, reply] = await call(api.SCardTransmit(id, A.SCARD_PCI_T1, command))
                    const bytes = new Uint8Array(reply)
                    if (bytes.length > 258) throw Error("Invalid card reply.")
                    return bytes
                } finally {
                    command.fill(0)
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
