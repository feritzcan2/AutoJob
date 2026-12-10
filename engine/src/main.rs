mod opencode;
mod personal_agent;
mod hooks;
mod history;
mod context_status;
mod compact;
mod claude;
mod startup_cursor;
mod resubmit;
use serde_json::{Value, json};
use std::io::{self, Write};
use std::path::Path;
use termloop_agent_runtime::{ObservedSession, spawn_agent_terminal, delivery::GeneratedInputDeliveryState};
use termloop_launch::{AgentObservationLaunch, AgentObservationLaunchTransport, LaunchRequest, CodexProjectTrust, ConversationHandle, McpConnection, PromptTemplate};
use termloop_terminal::{TerminalEvent, TerminalService, TerminalGrid, TerminalGridMemory};
use tokio::io::{AsyncBufReadExt, BufReader};

const TEMPLATE: PromptTemplate = PromptTemplate { id: "jobloop.application-assistant", version: 2, authored_body: "You are the assistant for one AutoJob web automation. Read AGENTS.md, call get_automation_context, then complete only the assigned task through the automation tools. Never report a result without evidence." };
fn emit(value:Value){let mut out=io::stdout().lock();let _=writeln!(out,"{value}");let _=out.flush();}
fn field<'a>(value:&'a Value,key:&str)->Result<&'a str,String>{value[key].as_str().filter(|s|!s.is_empty()).ok_or_else(||format!("Missing {key}"))}
fn now()->u64{std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64}

struct Engine {profile:bool, provider:String, compact:Option<compact::Delivery>, manual_draft:bool, compact_input_uncertain:bool, terminal:TerminalService, observed:Option<ObservedSession>, id:String, output:Option<tokio::task::JoinHandle<()>>, cursor:startup_cursor::StartupCursor, resubmit:Option<resubmit::Resubmit>}
impl Engine {
    fn stop(&mut self)->Result<(),String>{
        // The provider TUI and the Codex App Server are separate process trees;
        // failing to end one must not leave the other running.
        let terminal=if self.id.is_empty(){Ok(())}else{self.terminal.terminate(&self.id).map_err(|e|e.to_string())};
        let runtime=match self.observed.as_mut(){Some(runtime)=>runtime.close().map_err(|e|e.to_string()),None=>Ok(())};
        terminal.and(runtime)?;
        self.observed=None;
        if let Some(task)=self.output.take(){task.abort();}
        self.profile=false;self.id.clear();self.compact=None;self.resubmit=None;self.manual_draft=false;self.compact_input_uncertain=false;Ok(())
    }
    // Presses Enter again for a generated message left in the composer, and
    // reports it once those presses do not reach the provider.
    fn resubmit_stuck_delivery(&mut self){
        let Some(runtime)=self.observed.as_ref() else{return};
        let delivery=runtime.delivery_state();
        if !matches!(delivery,Some(GeneratedInputDeliveryState::Stalled|GeneratedInputDeliveryState::Blocked|GeneratedInputDeliveryState::Failed)){self.resubmit=None;return;}
        let idle=self.compact.is_none()&&!self.manual_draft&&matches!(runtime.observation().map(|o|o.state),Some(termloop_agents::AgentState::Idle|termloop_agents::AgentState::Interrupted));
        let now=std::time::Instant::now();
        match self.resubmit.get_or_insert_with(||resubmit::Resubmit::new(now)).step(now,idle){
            // Only an Enter the terminal confirms writing counts as a press.
            resubmit::Step::Press=>{let written=self.terminal.input_atomic_receipted_if_protocol_settled(&self.id,1,b"\r").is_ok_and(|write|tokio::task::block_in_place(||write.wait(std::time::Duration::from_millis(500)).is_ok()));if !written{if let Some(resubmit)=self.resubmit.as_mut(){resubmit.unwritten();}}emit(json!({"event":"delivery","sessionId":self.id,"state":"SubmitRepeated","written":written}));}
            resubmit::Step::Report=>emit(json!({"event":"delivery_failed","sessionId":self.id,"state":format!("{delivery:?}")})),
            resubmit::Step::Wait=>{}
        }
    }
    fn command(&mut self,v:&Value)->Result<Value,String>{
        match field(v,"op")? {
            "repair-history"=>{if self.observed.is_some()||!self.id.is_empty(){return Err("Stop the writer before history repair".into());}history::repair(v)}
            "validate-profile"=>personal_agent::validate(v),
            "catalog"=>Ok(json!(termloop_agents::agent_catalog().iter().map(|a|json!({"id":a.id,"label":a.label,"models":a.models,"permissions":a.permissions,"reasoning":a.reasoning,"supported":a.id!="gemini"})).collect::<Vec<_>>())),
            "validate"=>{termloop_launch::validate_agent_configuration(field(v,"provider")?,field(v,"model")?,field(v,"permission")?,field(v,"reasoning")?).map_err(|e|e.to_string())?;Ok(json!({}))}
            "hook"=>{let runtime=self.observed.as_mut().ok_or("No agent")?;if v["observation"]["sessionId"]!=self.id{return Err("Wrong session".into());}let token=field(v,"token")?;let accepted=runtime.hook(token,hooks::input(&v["observation"]),now());runtime.release_hook_response(token);Ok(json!({"accepted":accepted}))}

            "start"=>{
                if self.observed.is_some(){return Err("An agent is already running".into());}
                let provider=field(v,"provider")?;if !matches!(provider,"codex"|"claude"|"opencode"){return Err("This provider does not yet support JobLoop MCP".into());}
                if provider=="opencode" {
                    let capability=termloop_agents::discover_capabilities(provider);
                    if capability.available && capability.observation!=termloop_agents::ObservationCapability::LaunchScopedHook {
                        return Err("AutoJob automations need OpenCode 1.18.33–1.x for status tracking. Status tracking and session resume are not yet supported for OpenCode v2; choose a compatible 1.x version or another provider.".into());
                    }
                }
                let id=field(v,"sessionId")?;let cwd=field(v,"cwd")?;let directory=field(v,"runtimeDirectory")?;
                let config_path=Path::new(directory).join("mcp.json");
                // Jev tool calls legitimately wait minutes; ask the client for a long per-call limit.
                if provider=="claude"{std::fs::write(&config_path,json!({"mcpServers":{"jobloop":{"type":"http","url":field(v,"endpoint")?,"headers":{"Authorization":format!("Bearer {}",field(v,"token")?)},"timeout":600000}}}).to_string()).map_err(|e|e.to_string())?;}
                let mcp=McpConnection{endpoint:field(v,"endpoint")?,token:field(v,"token")?,claude_config_path:config_path.to_str().ok_or("Invalid config path")?,server_name:"jobloop",instructions:None};
                let mut runtime=ObservedSession::new(id.into(),1,provider.into(),self.terminal.clone());
                let conversation=v["resumeId"].as_str().map(|identity|ConversationHandle::from_native(provider,identity.into())).transpose().map_err(|e|e.to_string())?;
                let profile=personal_agent::for_launch(v)?;
                // The upstream template starts with a metadata header (id, version,
                // bindings) that means nothing to the model; keep the body only.
                let instructions=profile.as_ref().map(termloop_launch::personal_agent_provider_instructions).transpose().map_err(|e|e.to_string())?.map(|text|personal_agent::without_template_header(&text));
                let mut request=LaunchRequest::interactive(provider,cwd,if profile.is_some() { &termloop_launch::PERSONAL_AGENT_TEMPLATE } else { &TEMPLATE });
                if let Some(ref instructions)=instructions {request.provider_instructions_source=Some(&termloop_launch::PERSONAL_AGENT_TEMPLATE);request.provider_instructions=Some(instructions);}
                let project_trust=workspace_trust(v);request.codex_project_trust=project_trust;
                if let Some(ref conversation)=conversation{request.conversation=conversation.resume();}
                request.prompt=Some(v["prompt"].as_str().unwrap_or(TEMPLATE.authored_body));request.mcp=Some(mcp);
                let approved_tools:Vec<&str>=match v.get("approvedTools") {
                    None=>Vec::new(),
                    Some(Value::Array(tools)) if tools.len()<=64=>tools.iter().map(|tool|tool.as_str().ok_or_else(||"Invalid approved tool".to_string())).collect::<Result<_,_>>()?,
                    _=>return Err("Invalid approved tools".into()),
                };
                request.approved_tools=&approved_tools;
                // Workers need only JobLoop's MCP tools; ToolSearch loads them.
                if provider=="claude" && v["taskType"].as_str()==Some("automation") {request.builtin_tools=Some(&["ToolSearch"]);}
                request.model=field(v,"model")?;request.permission=field(v,"permission")?;request.reasoning=field(v,"reasoning")?;request.explicit_configuration=true;request.workspace_network=v["network"].as_bool();
                let executable=std::env::current_exe().map_err(|e|e.to_string())?;
                let mut settings=termloop_agents::provider_hook_settings(provider,&executable).map_err(|e|e.to_string())?;
                if provider=="claude" {
                    if let Some(ref mut settings)=settings {
                        let output=Path::new(directory).join(format!("context-{id}.jsonl"));
                        settings.content=context_status::settings(&settings.content,&executable,&output)?;
                        settings.inspectable_content=context_status::settings(&settings.inspectable_content,Path::new("jobloop-engine"),Path::new("<session-context>"))?;
                        if v["taskType"].as_str()==Some("automation") {
                            settings.content=automation_claude_settings(&settings.content)?;
                            settings.inspectable_content=automation_claude_settings(&settings.inspectable_content)?;
                        }
                    }
                }
                let observation_path=Path::new(directory).join("opencode-tui.json");
                if provider=="opencode" {
                    opencode::prepare(settings.as_mut().ok_or("Missing OpenCode observation settings")?, &observation_path)?;
                }
                let observation_path=observation_path.to_str().ok_or("Invalid observation path")?;
                let hook_endpoint=format!("{}/agent-observation",field(v,"endpoint")?.trim_end_matches("/mcp"));
                request.observation=Some(AgentObservationLaunch{session_id:id,endpoint:&hook_endpoint,token:runtime.token(),transport:if let Some(ref settings)=settings{match settings.delivery {termloop_agents::ProviderHookSettingsDelivery::InlineSettings=>AgentObservationLaunchTransport::InlineSettings{content:&settings.content,inspectable_content:&settings.inspectable_content},termloop_agents::ProviderHookSettingsDelivery::EnvironmentSettingsPath{variable}=>AgentObservationLaunchTransport::EnvironmentSettingsPath{variable,path:observation_path,content:&settings.content,inspectable_content:&settings.inspectable_content}}}else{AgentObservationLaunchTransport::DaemonOwnedBridge{endpoint:termloop_launch::CODEX_APP_SERVER_RUNTIME_PLACEHOLDER}}});
                let mut launch=termloop_launch::resolve(request).map_err(|e|e.to_string())?.into_payload();
                // A failed start reads "<error>" or "<error>: <stage and provider stderr>".
                if provider=="codex"{runtime.start_codex_with_project_trust(cwd,Path::new(directory),Some(mcp),&mut launch,None,project_trust).map_err(|e|e.to_string())?;}
                if let (Some(rows),Some(cols))=(v["rows"].as_u64(),v["cols"].as_u64()){
                    if rows<=1024 && cols<=4096 {
                        if let Some(grid)=TerminalGrid::new(rows as u16,cols as u16){self.terminal.seed_terminal_grids(TerminalGridMemory{latest:Some(grid),sessions:vec![(id.into(),grid)]});}
                    }
                }
                if provider=="opencode" {
                    let document_directory=if v["opencodeDocumentGuard"].as_bool()==Some(true) {Some(Path::new(directory))} else {None};
                    opencode::spawn(&self.terminal,id,cwd,&launch,v.get("opencodeCompaction"),document_directory)?;
                } else if provider=="claude" {
                    claude::spawn(&self.terminal,id,cwd,&launch,Path::new(directory))?;
                } else {spawn_agent_terminal(&self.terminal,id,1,cwd,&launch).map_err(|e|e.to_string())?;}
                if let Some(prompt)=launch.initial_input_submission(){runtime.enqueue(prompt);}
                let mut subscription=self.terminal.subscribe(id,1).map_err(|e|e.to_string())?;
                let output_session=id.to_owned();
                self.cursor=startup_cursor::StartupCursor::new();
                let (mut cursor,terminal)=(self.cursor.observer(),self.terminal.clone());
                self.output=Some(tokio::spawn(async move{loop{match subscription.recv().await{
                    Ok(TerminalEvent::Output(bytes))=>{cursor.output(&terminal,&output_session,&bytes);emit(json!({"event":"output","sessionId":output_session,"bytes":bytes}))},
                    Ok(TerminalEvent::Eof)=>{emit(json!({"event":"eof","sessionId":output_session}));break},
                    Ok(TerminalEvent::Gap(n))=>{cursor.gap();emit(json!({"event":"gap","sessionId":output_session,"count":n}))},
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(n))=>{cursor.gap();emit(json!({"event":"gap","sessionId":output_session,"count":n}))},
                    Err(_)=>break,
                }}}));
                self.profile=profile.is_some();self.provider=provider.into();self.id=id.into();self.observed=Some(runtime);Ok(json!({"started":true,"providerInstructions":instructions}))
            }
            "compact"=>{
                if field(v,"sessionId")?!=self.id{return Err("Wrong session".into());}
                let runtime=self.observed.as_mut().ok_or("No agent")?;runtime.poll(now());
                if v["nativeId"].as_str().is_some_and(|id|runtime.native_identity()!=Some(id)){return Err("Native session changed".into());}
                let state=runtime.observation().map(|o|o.state);
                let ready=self.terminal.input_readiness_snapshot(&self.id,1).map_err(|e|e.to_string())?.facts();
                if self.compact.is_some()||runtime.delivery_state().is_some()||self.manual_draft
                    ||state.and_then(|s|compact::submit_key(&self.provider,s)).is_none()||!ready.bracketed_paste_enabled{
                    return Ok(json!({"deferred":true,"reason":"The terminal is not ready for a command or has pending user input."}));
                }
                // begin only fails before a paste was enqueued. Those cases
                // can safely wait; later transport failures are never retried.
                match compact::Delivery::begin(&self.terminal,&self.id){
                    Ok(delivery)=>self.compact=Some(delivery),
                    Err(reason)=>return Ok(json!({"deferred":true,"reason":reason})),
                }
                Ok(json!({"accepted":true}))
            }
            "input"=>{
                let bytes=field(v,"text")?.as_bytes();
                if self.cursor.is_duplicate_reply(bytes){return Ok(json!({}));}
                let before=self.terminal.user_input_activity(&self.id,1).map_err(|e|e.to_string())?;
                self.terminal.input_user(&self.id,1,bytes).map_err(|e|e.to_string())?;
                let after=self.terminal.user_input_activity(&self.id,1).map_err(|e|e.to_string())?;
                if after.mutation_sequence>before.mutation_sequence{self.manual_draft=true;}
                else if bytes==b"\r"{self.manual_draft=false;self.compact_input_uncertain=false;}
                Ok(json!({}))
            }
            "resize"=>{let rows=v["rows"].as_u64().filter(|n|*n>=4&&*n<=1024).ok_or("Invalid rows")?;let cols=v["cols"].as_u64().filter(|n|*n>=20&&*n<=4096).ok_or("Invalid cols")?;self.terminal.resize(&self.id,rows as u16,cols as u16).map_err(|e|e.to_string())?;Ok(json!({}))}
            "message"=>{if self.compact.is_some(){return Err("Compact delivery is in progress".into());}if self.compact_input_uncertain{return Err("Compact input needs review before another automatic message".into());}let submission=termloop_launch::generated_submission(if self.profile { &termloop_launch::PERSONAL_AGENT_TEMPLATE } else { &TEMPLATE },field(v,"text")?).map_err(|e|e.to_string())?;let runtime=self.observed.as_mut().ok_or("No agent")?;if !runtime.enqueue(submission){return Err("Message queue full".into());}Ok(json!({"queued":true}))}
            "stop"=>{self.stop()?;Ok(json!({"stopped":true}))}
            _=>Err("Unknown command".into()),
        }
    }
}
#[tokio::main]
async fn main(){
    let directory=std::env::args().nth(1).expect("process registry directory required");
    if directory=="hook"{let _=termloop_agent_runtime::hook_forwarder::run_hook_client(hooks::Protocol).await;return;}
    if directory=="context-status"{if let Some(output)=std::env::args().nth(2){let _=context_status::run(Path::new(&output));}return;}
    let mut engine=Engine{profile:false,provider:String::new(),compact:None,manual_draft:false,compact_input_uncertain:false,terminal:TerminalService::with_process_registry(directory.into()),observed:None,id:String::new(),output:None,cursor:startup_cursor::StartupCursor::new(),resubmit:None};
    let mut lines=BufReader::new(tokio::io::stdin()).lines();let mut tick=tokio::time::interval(std::time::Duration::from_millis(100));let mut previous=String::new();let mut previous_identity=String::new();let mut previous_delivery=String::new();
    loop{tokio::select!{
        line=lines.next_line()=>{let Ok(Some(line))=line else{break};if line.len()>16*1024*1024{continue;}match serde_json::from_str::<Value>(&line){Ok(v)=>{let id=v["id"].clone();if line.len()>262144 && v["op"]!="validate-profile" {emit(json!({"id":id,"error":"Command too large"}));continue;}match tokio::task::block_in_place(||engine.command(&v)){Ok(result)=>emit(json!({"id":id,"result":result})),Err(error)=>emit(json!({"id":id,"error":error}))}},Err(e)=>emit(json!({"event":"error","error":e.to_string()}))}}
        _=tick.tick()=>{if let Some(runtime)=engine.observed.as_mut(){runtime.poll(now());if let Some(result)=engine.compact.as_ref().and_then(|delivery|delivery.poll(&engine.terminal,&engine.id,&engine.provider,runtime.observation().map(|o|o.state))){engine.compact=None;match result{Ok(())=>emit(json!({"event":"compaction","sessionId":engine.id,"state":"submitted"})),Err(error)=>{engine.manual_draft=true;engine.compact_input_uncertain=true;emit(json!({"event":"compaction","sessionId":engine.id,"state":"failed","error":error}));}}}let delivery=format!("{:?}",runtime.delivery_state());let delivery_key=format!("{}:{delivery}",engine.id);if delivery_key!=previous_delivery{emit(json!({"event":"delivery","sessionId":engine.id,"state":delivery}));previous_delivery=delivery_key;}if let Some(identity)=runtime.native_identity(){let key=format!("{}:{identity}",engine.id);if key!=previous_identity{emit(json!({"event":"identity","sessionId":engine.id,"nativeId":identity}));previous_identity=key;}}let state=format!("{:?}",runtime.observation().map(|o|o.state));let observation_key=format!("{}:{state}",engine.id);if observation_key!=previous{emit(json!({"event":"state","sessionId":engine.id,"state":state}));previous=observation_key;}engine.resubmit_stuck_delivery();}}
    }}
    let _=engine.stop();
}


// Only workspaces generated by the app get a per-launch trust override.
// Provider permission settings and the user's global trust file stay unchanged.
fn workspace_trust(input: &Value) -> CodexProjectTrust {
    match input["taskType"].as_str() {
        Some("automation") => CodexProjectTrust::ManagedWorkspace,
        _ => CodexProjectTrust::Inherit,
    }
}

// Automation workers call the model every few seconds and need only JobLoop
// tools: a 5-minute cache write costs less than a 1-hour one, and unrelated
// connectors would be re-read on every turn. No skill-listing setting: Claude
// Code 2.1.295 rejects skillListingBudgetFraction 0 and stops at a settings
// dialog before the first prompt.
fn automation_claude_settings(content: &str) -> Result<String, String> {
    let mut settings: Value = serde_json::from_str(content).map_err(|e| e.to_string())?;
    if !settings["env"].is_object() { settings["env"] = json!({}); }
    settings["env"]["FORCE_PROMPT_CACHING_5M"] = json!("1");
    settings["env"]["ENABLE_CLAUDEAI_MCP_SERVERS"] = json!("false");
    settings["allowedMcpServers"] = json!([{"serverName":"jobloop"}]);
    Ok(settings.to_string())
}

#[cfg(test)]
mod workspace_trust_tests {
    use super::*;
    #[test]
    fn only_managed_tasks_override_folder_trust() {
        assert_eq!(workspace_trust(&json!({"taskType":"automation"})), CodexProjectTrust::ManagedWorkspace);
        for value in [json!({}), json!({"taskType":"application"}), json!({"taskType":"unknown"}), json!({"taskType":"background"})] {
            assert_eq!(workspace_trust(&value), CodexProjectTrust::Inherit);
        }
    }
    #[test]
    fn automation_workers_keep_hooks_and_only_allow_jobloop_tools() {
        let value:Value=serde_json::from_str(&automation_claude_settings(r#"{"hooks":{"Stop":[]}}"#).unwrap()).unwrap();
        assert_eq!(value["hooks"],json!({"Stop":[]}));
        assert_eq!(value["env"]["FORCE_PROMPT_CACHING_5M"],"1");
        assert_eq!(value["allowedMcpServers"],json!([{"serverName":"jobloop"}]));
    }
}
