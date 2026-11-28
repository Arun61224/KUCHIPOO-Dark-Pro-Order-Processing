import { getUniwareConfig, getAccessToken, uniwarePost, safeText } from '../lib/uniware.js';

const BASE='/services/rest/v1/oms/shippingPackage/';
function send(res,status,payload){return res.status(status).json(payload);}
export default async function handler(req,res){
  res.setHeader('Cache-Control','no-store');
  if(req.method!=='POST'){res.setHeader('Allow','POST');return send(res,405,{ok:false,message:'Use POST.'});}
  try{
    const config=await getUniwareConfig();
    const token=await getAccessToken(config);
    const action=String(req.body?.action||'list');
    if(action==='list'){
      const requested=Array.isArray(req.body?.statuses)?req.body.statuses:['CREATED','PACKED','READY_TO_SHIP'];
      const allowed=new Set(['CREATED','PACKED','READY_TO_SHIP']);
      const statuses=requested.filter(s=>allowed.has(s));
      if(!statuses.length)return send(res,400,{ok:false,message:'Select a valid shipment status.'});
      const groups=[];
      for(const statusCode of statuses){
        const list=await uniwarePost(config,token,BASE+'getShippingPackages',{statusCode});
        const raw=Array.isArray(list.shippingPackages)?list.shippingPackages:[];
        const codes=raw.map(x=>typeof x==='string'?x:(x?.code||x?.shippingPackageCode)).filter(Boolean).slice(0,100);
        const details=[];
        for(let i=0;i<codes.length;i+=6){
          const batch=codes.slice(i,i+6);
          const settled=await Promise.allSettled(batch.map(shippingPackageCode=>uniwarePost(config,token,BASE+'getShippingPackageDetails',{shippingPackageCode})));
          for(let j=0;j<settled.length;j++){
            const item=settled[j];
            if(item.status==='fulfilled'){
              const dto=item.value.shippingPackageDetailDTO||{};
              const so=dto.saleOrderDetails||{};
              const lines=Array.isArray(dto.saleOrderItems)?dto.saleOrderItems:[];
              details.push({shippingPackageCode:dto.code||batch[j],saleOrderCode:dto.saleOrderCode||so.code||'',displayOrderCode:so.displayOrderCode||'',channel:so.channel||'',created:so.created||so.displayOrderDateTime||null,statusCode:dto.statusCode||statusCode,shippingProvider:dto.shippingProvider||'',trackingNumber:dto.trackingNumber||'',items:lines.map(x=>({sku:x.itemSku||x.sellerSkuCode||'',name:x.itemName||'',quantity:Number(x.quantity||1),status:x.statusCode||''}))});
            } else { details.push({shippingPackageCode:batch[j],statusCode,error:safeText(item.reason?.message||'Could not load package details',220)}); }
          }
        }
        groups.push({statusCode,count:raw.length,packages:details});
      }
      const total=groups.reduce((n,g)=>n+g.packages.length,0);
      return send(res,200,{ok:true,groups,total,limitPerStatus:100,note:total>=100?'Showing up to 100 packages per status. Narrow the statuses or use Uniware for larger batches.':undefined});
    }
    if(action==='get-label'){
      const shippingPackageCode=String(req.body?.shippingPackageCode||'').trim();
      if(!shippingPackageCode||shippingPackageCode.length>120)return send(res,400,{ok:false,message:'A valid shipping package code is required.'});
      const url=new URL('/services/rest/v1/oms/shipment/show',config.base.origin);
      url.searchParams.set('shippingPackageCodes',shippingPackageCode);
      const response=await fetch(url,{method:'GET',headers:{Accept:'application/pdf',Authorization:`Bearer ${token}`,Facility:config.facility}});
      if(!response.ok){const raw=await response.text();throw Object.assign(new Error(`Uniware label PDF failed (HTTP ${response.status}): ${safeText(raw,500)}`),{code:'LABEL_PDF_FAILED',upstreamStatus:response.status});}
      const bytes=Buffer.from(await response.arrayBuffer());
      return send(res,200,{ok:true,shippingPackageCode,fileName:`${shippingPackageCode}-label.pdf`,contentType:response.headers.get('content-type')||'application/pdf',pdfBase64:bytes.toString('base64')});
    }
    if(action==='create-label'){
      const shippingPackageCode=String(req.body?.shippingPackageCode||'').trim();
      if(!shippingPackageCode||shippingPackageCode.length>120)return send(res,400,{ok:false,message:'A valid shipping package code is required.'});
      const result=await uniwarePost(config,token,BASE+'createInvoiceAndGenerateLabel',{shippingPackageCode,generateUniwareShippingLabel:true});
      return send(res,200,{ok:true,result:{successful:result.successful!==false,shippingPackageCode:result.shippingPackageCode||shippingPackageCode,invoiceCode:result.invoiceCode||'',invoiceDisplayCode:result.invoiceDisplayCode||'',shippingProviderCode:result.shippingProviderCode||'',trackingNumber:result.trackingNumber||'',shippingLabelLink:result.shippingLabelLink||'',label:result.label||'',trackingLink:result.trackingLink||'',message:safeText(result.message||'Invoice and label request completed.',300)}});
    }
    return send(res,400,{ok:false,message:'Unknown order-processing action.'});
  }catch(error){
    console.error('Order processing API error',JSON.stringify({code:error.code||'ORDER_PROCESSING_FAILED',upstreamStatus:error.upstreamStatus||null,diagnostic:error.diagnostic||null,message:safeText(error.message||'Unknown error',700)}));
    return send(res,error.upstreamStatus||500,{ok:false,code:error.code||'ORDER_PROCESSING_FAILED',message:safeText(error.message||'Uniware order processing failed.',700),diagnostic:error.diagnostic||undefined});
  }
}
