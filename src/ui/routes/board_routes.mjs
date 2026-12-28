import {uploadAsset} from './asset_routes.mjs';
import {editBoard} from '../../core/direction.mjs';

export async function handleBoard({method,request,response,ctx}) {
  const send = (code, value) => ctx.sendJson(response,code,value);
  const body = method === 'POST' ? await ctx.readBody(request) : null;
  const preset = ctx.getKv('rp_mainline_state')?.preset || 'windblume';
  const books = ctx.getKv('director_boards') || {};
  const current = books[preset] || {board:null,text:'',rev:0};
  if (method === 'GET') return send(200,{ok:true,preset,...current});
  if (!body) return send(405,{ok:false,code:'METHOD_NOT_ALLOWED'});
  if (body.preset!==preset || body.expectedRev!==current.rev) return send(409,{ok:false,code:'STALE_BOARD'});
  if (body.op === 'shotImage') {
    if (!['actorId','sceneId'].includes(body.field) || !/^data:image\/(png|jpeg|webp|gif);base64,/.test(body.dataUrl)) {
      return send(400,{ok:false,code:'INVALID_SHOT_IMAGE'});
    }
    let asset;
    uploadAsset(ctx,response,{slot:'frame_director',dataUrl:body.dataUrl,filename:body.filename},item=>{
      asset=item;
      const drafts=ctx.getKv('director_images') || {};
      ctx.setKv('director_images',{...drafts,[item.assetId]:item.url});
    });
    if (asset) return send(200,{ok:true,url:asset.url});
    return;
  }
  const result = editBoard(body.board,{type:'replay'});
  if (!result.ok || typeof body.text!=='string' || body.text.length>100000 || result.board.shots.length>2000) {
    return send(400,{ok:false,code:'INVALID_BOARD'});
  }
  const next = {board:result.board,text:body.text,rev:current.rev+1};
  ctx.setKv('director_boards',{...books,[preset]:next});
  return send(200,{ok:true,preset,...next});
}
