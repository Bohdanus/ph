// Publication decisions must use the stored commit graph, even in a checkout
// with refs/replace or legacy info/grafts. GIT_NO_REPLACE_OBJECTS alone does
// not disable grafts. Override inherited values as well.
export function publicationGraphEnv(env = process.env) {
  return {
    ...env,
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_GRAFT_FILE: '',
  };
}
