/**
 * The one function of `qrcode` the page uses: the matrix of a code, which the page draws itself. The package carries no
 * types of its own, and no other package is taken for them.
 */
declare module 'qrcode' {
  export interface QRCodeMatrix {
    /** How many modules a side has. */
    readonly size: number
    /** One for each module, row after row: dark where it is not zero. */
    readonly data: ArrayLike<number | boolean>
  }
  export function create(
    text: string,
    options?: { readonly errorCorrectionLevel?: 'L' | 'M' | 'Q' | 'H' },
  ): { readonly modules: QRCodeMatrix }
}
