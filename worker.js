export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // serve existing website files
    const response = await env.ASSETS.fetch(request);

    return response;
  }
};