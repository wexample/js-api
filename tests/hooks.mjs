// What lets node run the sources as they are written for the bundler: an
// import without its `.ts` finds it.
export async function resolve(specifier, context, next) {
  try {
    return await next(specifier, context);
  } catch (error) {
    if ((specifier.startsWith('.') || specifier.startsWith('@wexample/')) && !specifier.endsWith('.ts')) {
      return next(`${specifier}.ts`, context);
    }

    throw error;
  }
}
