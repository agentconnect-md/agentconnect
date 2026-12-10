type KeyLike = { isComposing?: boolean; keyCode?: number; nativeEvent?: { isComposing?: boolean; keyCode?: number } }

/** True for a keydown an IME owns: Safari ends the composition before its confirming Enter, which only `keyCode` 229 still marks. */
export function isImeKey(event: KeyLike): boolean {
  const native = event.nativeEvent ?? event
  return native.isComposing === true || native.keyCode === 229
}
