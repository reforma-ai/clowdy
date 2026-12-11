import {chromium} from '/Users/bionic/WORK/Reforma/reforma/node_modules/playwright/index.mjs';
const browser = await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
const page=await browser.newPage({viewport:{width:1718,height:1035},deviceScaleFactor:1});
const session={backendId:'backend',userId:'person',csrf:'fixture',expiresAt:9999999999999};
await page.route('**/auth/**', async route=>{
 const path=new URL(route.request().url()).pathname;
 const body=path.endsWith('/session')?session:path.endsWith('/capabilities')?{mode:'public',publicOrigin:'http://127.0.0.1:5276',organizationCreation:true,emailVerification:false}:path.endsWith('/directory')?{account:{id:'person',name:'Thomas Anderson'},organizations:[{id:'org',name:'Demo Organization',role:'admin'}],spaces:[{id:'space',teamId:'org',name:'Engineering'}]}:path.endsWith('/members')?{users:[{id:'person',name:'Thomas Anderson'},{id:'jane',name:'Jane Cooper'}],memberships:[{userId:'person',teamId:'org',role:'admin',spaceAccess:'all'},{userId:'jane',teamId:'org',role:'member',spaceAccess:'all'}]}:path.endsWith('/policy')||path.endsWith('/preferences')||path.endsWith('/space-settings')?{values:{},effective:{},sources:{}}:[];
 await route.fulfill({json:body});
});
for(const width of [1718,390]) {
 await page.setViewportSize({width,height:1035});
 for(const [name,url] of [['people','/organizations/org/people'],['spaces','/organizations/org/spaces'],['detail','/organizations/org/spaces/space'],['policy','/organizations/org/policy'],['account','/account']]) {
 await page.goto('http://127.0.0.1:5276'+url); await page.waitForTimeout(650);await page.screenshot({path:process.cwd()+'/.briefback/web-administration/screenshots/'+name+'-'+width+'.png',fullPage:true});
 if(name==='detail'){ await page.getByRole('button',{name:'Create AI member',exact:true}).click();await page.screenshot({path:process.cwd()+'/.briefback/web-administration/screenshots/profile-'+width+'.png',fullPage:true}); }
 if(name==='people'){ await page.getByRole('button',{name:'Invite person',exact:true}).click();await page.screenshot({path:process.cwd()+'/.briefback/web-administration/screenshots/invite-'+width+'.png',fullPage:true}); }
 console.log(name,width,await page.locator('h1').textContent(),await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth));
 }
}
await browser.close();
