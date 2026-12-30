// Test-only fixture helper. Node's startup proxy dispatcher may survive
// deletion of process.env inside a test worker. Force a direct loopback
// dispatcher for the lifetime of the disposable HTTP fixtures.
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";

class LoopbackAgent extends Agent {
  dispatch(options, handler) {
    const url=new URL(options.origin);
    if(url.protocol!=="http:"||url.hostname!=="127.0.0.1"||!url.port||url.username||url.password)
      throw new Error("test dispatcher permits only explicit loopback HTTP origins");
    return super.dispatch(options,handler);
  }
}
export function installLoopbackDispatcher(){
  const previous=getGlobalDispatcher(),agent=new LoopbackAgent({connections:64});
  setGlobalDispatcher(agent);
  let restored=false;
  return async()=>{
    if(restored)return;
    restored=true;
    setGlobalDispatcher(previous);
    await agent.destroy();
  };
}
