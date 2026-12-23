/**
 * react-hook-form's field `name` is a dot-path into a nested object: its internal
 * get/set treat "." as a path separator, the way lodash's `_.get`/`_.set` do.
 */
export function rhfName(key: string): string {
  return key.replaceAll(".", "__");
}
