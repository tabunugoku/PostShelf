// ブラウザの型が推移的に読み込まれると、対応する @ts-expect-error が未使用になって型検査が失敗する。
// @ts-expect-error サーバーから Chrome 拡張の API は使えない
type ExtensionApi = typeof chrome;
// @ts-expect-error サーバーにウィンドウはない
type BrowserWindow = typeof window;
// @ts-expect-error サーバーに DOM はない
type BrowserDocument = typeof document;

export {};
