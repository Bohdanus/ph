// Publication decisions must use the stored commit graph, even in a checkout
// with refs/replace or legacy info/grafts. GIT_NO_REPLACE_OBJECTS alone does
// not disable grafts. Override inherited values as well.
export function publicationGraphEnv(env = process.env) {
  return {
    // Windows environment keys are case-insensitive. Remove alternate spellings
    // before setting the protected values so Node cannot select an inherited one.
    ...Object.fromEntries(
      Object.entries(env).filter(([key]) => !['GIT_NO_REPLACE_OBJECTS', 'GIT_GRAFT_FILE'].includes(key.toUpperCase()))
    ),
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_GRAFT_FILE: '',
  };
}
