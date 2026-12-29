import {afterAll,expect,test} from 'bun:test';
import {closeFixtures,fixture} from '../../../../apps/daemon/test/backend-workspace-fixture';
afterAll(closeFixtures);
test('explicit false keeps the supported daemon target provider and operation disabled',async()=>{
    const f=await fixture({enableHostedBrowserTargets:false});
    expect(f.h.daemon.services.hostedBrowserTargets).toBeUndefined();
    const response=await f.remote(f.client.token,'health');expect(response.status).toBe(200);
    const health=await response.json() as {workspace:{operations:string[]}};
    expect(health.workspace.operations).not.toContain('hosted-browser-target');
});
