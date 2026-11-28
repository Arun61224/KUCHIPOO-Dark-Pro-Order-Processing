const DEFAULT_MASTER_CSV_URL='https://docs.google.com/spreadsheets/d/1RbuMEHPVJHpa58cThGGKHX9mjOt50VKU7BN9_3Kvy10/export?format=csv';
export default async function handler(req,res){
  if(req.method!=='GET'){res.setHeader('Allow','GET');return res.status(405).json({configured:false,message:'Use GET.'});}
  const url=process.env.PRODUCT_MASTER_CSV_URL||DEFAULT_MASTER_CSV_URL;
  try{const parsed=new URL(url);if(parsed.protocol!=='https:')throw new Error('Product Master URL must use HTTPS.');const response=await fetch(parsed,{headers:{Accept:'text/csv,text/plain;q=0.9,*/*;q=0.8'},signal:AbortSignal.timeout?AbortSignal.timeout(20000):undefined});if(!response.ok)throw new Error(`Google Sheet fetch failed (HTTP ${response.status}).`);const csv=await response.text();if(!csv||csv.length<10)throw new Error('Google Sheet returned an empty CSV. Check Anyone with link – Viewer access.');res.setHeader('Cache-Control','s-maxage=300, stale-while-revalidate=60');return res.status(200).json({configured:true,csv,source:'Google Sheets',cachedForSeconds:300});}
  catch(e){console.error('Product Master fetch failed',e.message);return res.status(502).json({configured:false,error:e.message,message:'Could not read Product Master Google Sheet. Confirm Anyone with link – Viewer access.'});}
}
