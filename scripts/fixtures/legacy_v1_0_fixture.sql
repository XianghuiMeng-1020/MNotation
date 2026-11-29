-- SYNTHETIC fixture shaped like data written by release v1.0 (schema = migrations 0001,0002,0003,0013,0014).
-- No real participant, workshop or consent data. Emails use the reserved example.org domain.
-- It deliberately contains messy legacy realities:
--   * llm_labels with accepted_label set by a *shared* slot (one row per item/phase/mode, not per participant)
--   * H1 labels that may or may not have been influenced by an AI label (unknowable)
--   * incomplete records on both sides, several prompt modes, legacy timing fields (some NULL, some 0)
--   * no field anywhere that says whether an AI label was accepted individually or in bulk.
INSERT INTO users(user_id,email,display_name,created_at,last_active_at) VALUES
 ('usr_l_owner','legacy.owner@example.org','Legacy Owner','2025-03-01T08:00:00.000Z','2025-03-02T09:00:00.000Z'),
 ('usr_l_a','legacy.a@example.org','Coder A','2025-03-01T08:05:00.000Z',NULL),
 ('usr_l_b','legacy.b@example.org','Coder B','2025-03-01T08:06:00.000Z',NULL),
 ('usr_l_c','legacy.c@example.org','Coder C','2025-03-01T08:07:00.000Z',NULL);

INSERT INTO projects(project_id,name,description,owner_id,data_type,granularity,sampling_method,coding_method,settings_json,created_at,updated_at) VALUES
 ('prj_legacy_1','Legacy sentence project','synthetic','usr_l_owner','sentence','row_per_item','random','both','{"enable_ranking":true}','2025-03-01T08:10:00.000Z','2025-03-02T09:00:00.000Z'),
 ('prj_legacy_2','Legacy dialogue project','synthetic','usr_l_owner','dialogue','dialogue','random','both','{}','2025-03-01T10:00:00.000Z','2025-03-01T10:00:00.000Z');

INSERT INTO project_members(project_id,user_id,role,joined_at) VALUES
 ('prj_legacy_1','usr_l_owner','owner','2025-03-01T08:10:00.000Z'),('prj_legacy_1','usr_l_a','coder','2025-03-01T08:11:00.000Z'),
 ('prj_legacy_1','usr_l_b','coder','2025-03-01T08:12:00.000Z'),('prj_legacy_1','usr_l_c','coder','2025-03-01T08:13:00.000Z'),
 ('prj_legacy_2','usr_l_owner','owner','2025-03-01T10:00:00.000Z'),('prj_legacy_2','usr_l_a','coder','2025-03-01T10:01:00.000Z');

INSERT INTO datasets(dataset_id,project_id,filename,file_format,r2_key,row_count,chunk_config_json,status,uploaded_by,created_at) VALUES
 ('ds_l_1','prj_legacy_1','legacy.csv','csv','prj_legacy_1/ds_l_1/legacy.csv',8,'{"mode":"row_per_item"}','processed','usr_l_owner','2025-03-01T08:20:00.000Z'),
 ('ds_l_2','prj_legacy_2','legacy_dialogue.csv','csv','prj_legacy_2/ds_l_2/d.csv',3,'{"mode":"dialogue"}','processed','usr_l_owner','2025-03-01T10:05:00.000Z');

INSERT INTO data_items(item_id,dataset_id,project_id,ordering,content_text,context_json,meta_json,source_row,created_at) VALUES
 ('itm_l_1','ds_l_1','prj_legacy_1',1,'Legacy sentence one, clearly positive.','{}','{}',1,'2025-03-01T08:21:00.000Z'),
 ('itm_l_2','ds_l_1','prj_legacy_1',2,'Legacy sentence two, clearly negative.','{}','{}',2,'2025-03-01T08:21:00.000Z'),
 ('itm_l_3','ds_l_1','prj_legacy_1',3,'Legacy sentence three, neutral.','{}','{}',3,'2025-03-01T08:21:00.000Z'),
 ('itm_l_4','ds_l_1','prj_legacy_1',4,'Legacy sentence four, mixed feelings.','{}','{}',4,'2025-03-01T08:21:00.000Z'),
 ('itm_l_5','ds_l_1','prj_legacy_1',5,'=SUM(A1) legacy formula-like text, 引号 "quoted"','{}','{}',5,'2025-03-01T08:21:00.000Z'),
 ('itm_l_6','ds_l_1','prj_legacy_1',6,'Legacy sentence six, only AI saw it.','{}','{}',6,'2025-03-01T08:21:00.000Z'),
 ('itm_l_7','ds_l_1','prj_legacy_1',7,'Legacy sentence seven, only humans saw it.','{}','{}',7,'2025-03-01T08:21:00.000Z'),
 ('itm_l_8','ds_l_1','prj_legacy_1',8,'Legacy sentence eight, untouched.','{}','{}',8,'2025-03-01T08:21:00.000Z'),
 ('itm_d_1','ds_l_2','prj_legacy_2',1,'A: hello B: hi there','{"speakers":["A","B"]}','{}',1,'2025-03-01T10:06:00.000Z'),
 ('itm_d_2','ds_l_2','prj_legacy_2',2,'A: how are you B: fine','{"speakers":["A","B"]}','{}',2,'2025-03-01T10:06:00.000Z'),
 ('itm_d_3','ds_l_2','prj_legacy_2',3,'A: bye B: bye','{"speakers":["A","B"]}','{}',3,'2025-03-01T10:06:00.000Z');

INSERT INTO coding_schemes(scheme_id,project_id,version,labels_json,created_by,change_note,is_active,created_at) VALUES
 ('sch_l_1a','prj_legacy_1',1,'[{"code":"POSITIVE"},{"code":"NEGATIVE"},{"code":"NEUTRAL"}]','usr_l_owner','v1',0,'2025-03-01T08:15:00.000Z'),
 ('sch_l_1b','prj_legacy_1',2,'[{"code":"POSITIVE"},{"code":"NEGATIVE"},{"code":"NEUTRAL"},{"code":"MIXED"}]','usr_l_owner','added MIXED',1,'2025-03-01T08:30:00.000Z'),
 ('sch_l_2','prj_legacy_2',1,'[{"code":"GREETING"},{"code":"SMALLTALK"},{"code":"CLOSING"}]','usr_l_owner','v1',1,'2025-03-01T10:02:00.000Z');

INSERT INTO assignments(project_id,user_id,item_id,phase,task,status,ordering,created_at) VALUES
 ('prj_legacy_1','usr_l_a','itm_l_1','normal','manual','done',1,'2025-03-01T08:40:00.000Z'),
 ('prj_legacy_1','usr_l_a','itm_l_2','normal','manual','done',2,'2025-03-01T08:40:00.000Z'),
 ('prj_legacy_1','usr_l_a','itm_l_3','normal','manual','done',3,'2025-03-01T08:40:00.000Z'),
 ('prj_legacy_1','usr_l_a','itm_l_8','normal','manual','todo',4,'2025-03-01T08:40:00.000Z'),
 ('prj_legacy_1','usr_l_b','itm_l_1','normal','manual','done',1,'2025-03-01T08:40:00.000Z'),
 ('prj_legacy_1','usr_l_b','itm_l_2','normal','manual','todo',2,'2025-03-01T08:40:00.000Z'),
 ('prj_legacy_1','usr_l_c','itm_l_4','normal','manual','done',1,'2025-03-01T08:40:00.000Z'),
 ('prj_legacy_1','usr_l_c','itm_l_7','active','manual','done',2,'2025-03-01T08:40:00.000Z');

INSERT INTO manual_labels(project_id,user_id,item_id,phase,label,scheme_version,created_at,updated_at) VALUES
 ('prj_legacy_1','usr_l_a','itm_l_1','normal','POSITIVE',1,'2025-03-01T08:50:00.000Z','2025-03-01T08:50:00.000Z'),
 ('prj_legacy_1','usr_l_a','itm_l_2','normal','NEGATIVE',1,'2025-03-01T08:51:00.000Z','2025-03-01T08:51:00.000Z'),
 ('prj_legacy_1','usr_l_a','itm_l_3','normal','NEUTRAL',2,'2025-03-01T08:52:00.000Z','2025-03-01T08:55:00.000Z'),
 ('prj_legacy_1','usr_l_b','itm_l_1','normal','NEUTRAL',1,'2025-03-01T09:00:00.000Z','2025-03-01T09:00:00.000Z'),
 ('prj_legacy_1','usr_l_c','itm_l_4','normal','MIXED',2,'2025-03-01T09:10:00.000Z','2025-03-01T09:10:00.000Z'),
 ('prj_legacy_1','usr_l_c','itm_l_7','active','POSITIVE',2,'2025-03-01T09:20:00.000Z','2025-03-01T09:20:00.000Z'),
 ('prj_legacy_1','usr_l_a','itm_l_5','normal','NEGATIVE',2,'2025-03-01T09:30:00.000Z','2025-03-01T09:30:00.000Z');

INSERT INTO llm_labels(project_id,item_id,phase,mode,predicted_label,accepted_label,accepted_by,raw_json,model,created_at,confidence,reasoning) VALUES
 ('prj_legacy_1','itm_l_1','normal','prompt1','POSITIVE','POSITIVE','usr_l_a','{"label":"POSITIVE"}','qwen-plus','2025-03-01T09:40:00.000Z',0.93,'obviously positive'),
 ('prj_legacy_1','itm_l_1','normal','prompt2','POSITIVE',NULL,NULL,'{"label":"POSITIVE"}','qwen-plus','2025-03-01T09:41:00.000Z',NULL,NULL),
 ('prj_legacy_1','itm_l_2','normal','prompt1','NEUTRAL','NEUTRAL','usr_l_b','{"label":"NEUTRAL"}','qwen-plus','2025-03-01T09:42:00.000Z',0.51,'ambiguous'),
 ('prj_legacy_1','itm_l_3','normal','custom','NEUTRAL',NULL,NULL,'{"label":"NEUTRAL"}','qwen-plus','2025-03-01T09:43:00.000Z',NULL,NULL),
 ('prj_legacy_1','itm_l_4','normal','prompt1','NEGATIVE',NULL,NULL,'{"label":"NEGATIVE"}','qwen-plus','2025-03-01T09:44:00.000Z',0.4,NULL),
 ('prj_legacy_1','itm_l_5','normal','prompt2','NEGATIVE','NEGATIVE','usr_l_a','{"label":"NEGATIVE"}','qwen-plus','2025-03-01T09:45:00.000Z',NULL,NULL),
 ('prj_legacy_1','itm_l_6','normal','prompt1','MIXED',NULL,NULL,'{"label":"MIXED"}','qwen-plus','2025-03-01T09:46:00.000Z',NULL,NULL);

INSERT INTO label_attempts(attempt_id,project_id,user_id,item_id,phase,task,llm_mode,selected_option,display_at_epoch_ms,answer_at_epoch_ms,active_ms,hidden_ms,idle_ms,hidden_count,blur_count,is_valid,invalid_reason,created_at) VALUES
 ('att_l_1','prj_legacy_1','usr_l_a','itm_l_1','normal','manual',NULL,'POSITIVE',1740819000000,1740819004200,4200,0,0,0,0,1,'','2025-03-01T08:50:00.000Z'),
 ('att_l_2','prj_legacy_1','usr_l_a','itm_l_2','normal','manual',NULL,'NEGATIVE',1740819060000,1740819061000,0,0,0,0,0,1,'','2025-03-01T08:51:00.000Z'),
 ('att_l_3','prj_legacy_1','usr_l_b','itm_l_1','normal','llm','prompt1','NEUTRAL',NULL,NULL,NULL,NULL,NULL,0,0,1,'','2025-03-01T09:00:00.000Z'),
 ('att_l_4','prj_legacy_1','usr_l_c','itm_l_4','normal','manual',NULL,'MIXED',1740819700000,1740819703500,3500,200,0,1,2,0,'too_fast','2025-03-01T09:10:00.000Z');
INSERT INTO interaction_events(event_id,attempt_id,t_perf_ms,t_epoch_ms,type,payload_json,created_at) VALUES
 ('evt_l_1','att_l_1',10.5,1740819000010,'focus','{}','2025-03-01T08:50:00.000Z'),
 ('evt_l_2','att_l_1',4210.0,1740819004210,'click','{"label":"POSITIVE"}','2025-03-01T08:50:00.000Z');

INSERT INTO prompts(project_id,prompt_key,prompt_text,version,updated_at) VALUES
 ('prj_legacy_1','prompt1','Classify sentiment.',1,'2025-03-01T08:16:00.000Z'),('prj_legacy_1','prompt2','Classify sentiment with examples.',2,'2025-03-01T08:17:00.000Z');
INSERT INTO config(project_id,key,value,updated_at) VALUES ('prj_legacy_1','irr_snapshot_note','legacy','2025-03-01T11:00:00.000Z');
INSERT INTO al_runs(run_id,project_id,created_at,status,detail_json) VALUES ('al_legacy_1','prj_legacy_1','2025-03-01T12:00:00.000Z','done','{"note":"Placeholder AL run. Use run-step for full ED-AL."}');
INSERT INTO al_scores(project_id,item_id,score,reason,updated_at) VALUES ('prj_legacy_1','itm_l_4',0.8,'legacy','2025-03-01T12:00:00.000Z');
INSERT INTO audit_log(audit_id,project_id,user_id,action,resource_type,resource_id,detail_json,created_at) VALUES ('aud_l_1','prj_legacy_1','usr_l_a','label.submit','item','itm_l_1','{"label":"POSITIVE"}','2025-03-01T08:50:00.000Z');
