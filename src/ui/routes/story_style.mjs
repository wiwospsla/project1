const styles = ['subtle','direct','echo'];
const scopeOf = rp => rp?.preset || 'windblume';
// Preferences belong to the local author and preset, independent of fictional events and save rollback.
export function storyStyle(ctx,rp) {
  const scope = scopeOf(rp);
  const saved = ctx.getKv(`story_style:${scope}`) || {};
  const counts = {subtle:0,direct:0,echo:0};
  const history = saved.history || [];
  for (const item of history) if (styles.includes(item.style)) counts[item.style]++;
  const latest = history.at(-1)?.style;
  const enabled = saved.enabled === true;
  const preferred = enabled ? latest || 'auto' : 'auto';
  return {ok:true,scope,enabled,history,counts,preferred,rev:saved.rev || 0};
}
export function chooseStyle(input,profile) {
  return styles.includes(input) ? input : profile.preferred;
}
export async function handleStyle({method,request,response,ctx}) {
  const body = method === 'POST' ? await ctx.readBody(request) : null;
  const rp = ctx.getKv('rp_mainline_state');
  const current = storyStyle(ctx,rp);
  const send = (code,data) => ctx.sendJson(response,code,data);
  if (method === 'GET') return send(200,current);
  if (!body) return send(405,{ok:false,code:'METHOD_NOT_ALLOWED'});
  if (body.expectedRev !== current.rev || body.scope !== current.scope) return send(409,{ok:false,code:'STALE_STYLE'});
  const next = {enabled:current.enabled,history:current.history.slice(),rev:current.rev+1};
  if (body.op === 'toggle' && typeof body.enabled === 'boolean') next.enabled = body.enabled;
  else if (body.op === 'prefer' && [...styles,'auto'].includes(body.style)) {
    next.enabled = true;
    next.history = [...next.history,{style:body.style,turn:rp?.turn || 0}].slice(-32);
  } else if (body.op === 'undo') next.history.pop();
  else if (body.op === 'clear') { next.history = []; next.enabled = false; }
  else return send(400,{ok:false,code:'INVALID_STYLE'});
  ctx.setKv(`story_style:${current.scope}`,next);
  return send(200,storyStyle(ctx,rp));
}
