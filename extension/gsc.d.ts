type PcscResult<T extends unknown[]> = PromiseLike<{
    get(success: (...values: T) => void, failure: (error: number) => void): void
}>

declare namespace GoogleSmartCard {
    namespace PcscLiteCommon.Constants {
        const SERVER_OFFICIAL_APP_ID: string
    }
    namespace PcscLiteClient {
        class Context {
            constructor(name: string, id: string)
            addOnInitializedCallback(callback: (api: API) => void): void
            addOnDisposeCallback(callback: () => void): void
            initialize(): void
            dispose(): void
        }
        class API {
            static SCARD_SCOPE_SYSTEM: number
            static SCARD_SHARE_SHARED: number
            static SCARD_PROTOCOL_T1: number
            static SCARD_PCI_T1: object
            static SCARD_LEAVE_CARD: number
            static SCARD_RESET_CARD: number
            static SCARD_UNPOWER_CARD: number
            SCardBeginTransaction(handle: number): PcscResult<[]>
            SCardEndTransaction(handle: number, disposition: number): PcscResult<[]>
            SCardEstablishContext(scope: number, a: null, b: null): PcscResult<[number]>
            SCardListReaders(context: number, groups: null): PcscResult<[string[]]>
            SCardConnect(
                context: number,
                reader: string,
                share: number,
                protocol: number,
            ): PcscResult<[number, number]>
            SCardTransmit(
                handle: number,
                pci: object,
                command: number[],
            ): PcscResult<[object, ArrayBuffer | number[]]>
            SCardDisconnect(handle: number, disposition: number): PcscResult<[]>
            SCardReleaseContext(context: number): PcscResult<[]>
        }
    }
}
declare function importScripts(...urls: string[]): void
