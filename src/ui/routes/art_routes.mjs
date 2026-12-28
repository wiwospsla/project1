import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';

// Only the local operator selects the image adapter. Never forward dialogue credentials.
export function artHandler(adapterPath,generate) {
  let busy = false;
  return async (request,response,ctx) => {
    const send = (status,message) => ctx.sendJson(response,status,{ok:false,message});
    const origin = request.headers.origin;
    if (request.method !== 'POST' || origin !== `http://127.0.0.1:${request.socket.localPort}` ||
        !request.headers['content-type']?.startsWith('application/json')) return send(403,'请从本机 P1 页面发起');
    if (!adapterPath && !generate) return send(503,'当前服务未启用生图，可导入本地图片');
    const {prompt,kind} = await ctx.readBody(request);
    if (!['actor','scene'].includes(kind) || typeof prompt !== 'string' || !prompt.trim() || prompt.length>2500) {
      return send(400,'请检查目标类型和提示词长度（1–2500 字）');
    }
    if (busy) return send(409,'正在生成另一张图片，请等待完成');
    busy = true;
    let dir;
    try {
      dir = mkdtempSync(join(tmpdir(),'p1-art-'));
      const run = generate || (await import(pathToFileURL(adapterPath).href)).generateImage;
      const size = kind === 'actor' ? '1024x1408' : '1536x864';
      const result = await run({prompt,size,n:1,outDir:dir,name:'candidate',timeoutMs:600000});
      const png = readFileSync(result.files[0]);
      if (!response.destroyed) ctx.sendJson(response,200,{ok:true,dataUrl:'data:image/png;base64,'+png.toString('base64')});
    } catch { if (!response.destroyed) send(502,'生成未完成，请检查图片服务。未自动重试。'); }
    finally { busy=false; if (dir) rmSync(dir,{recursive:true,force:true}); }
  };
}
