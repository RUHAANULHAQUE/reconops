CREATE TABLE "audit_logs" (
	"id" serial PRIMARY KEY NOT NULL,
	"batch_id" integer,
	"actor_uid" text NOT NULL,
	"actor_email" text NOT NULL,
	"actor_role" text NOT NULL,
	"action" text NOT NULL,
	"target" text NOT NULL,
	"details" text NOT NULL,
	"prev_hash" text DEFAULT 'GENESIS' NOT NULL,
	"entry_hash" text DEFAULT '' NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"before_json" jsonb,
	"after_json" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bank_statements" (
	"id" serial PRIMARY KEY NOT NULL,
	"bank_txn_id" text NOT NULL,
	"value_date" text NOT NULL,
	"utr_number" text NOT NULL,
	"credit_paise" bigint DEFAULT 0 NOT NULL,
	"debit_paise" bigint DEFAULT 0 NOT NULL,
	"narration" text DEFAULT '' NOT NULL,
	"bank_account" text DEFAULT '' NOT NULL,
	"source_format" text DEFAULT 'csv' NOT NULL,
	"last_batch_id" integer,
	"ingested_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "bank_statements_bank_txn_id_unique" UNIQUE("bank_txn_id")
);
--> statement-breakpoint
CREATE TABLE "chargeback_cases" (
	"id" serial PRIMARY KEY NOT NULL,
	"case_code" text NOT NULL,
	"order_id" text NOT NULL,
	"settlement_id" text DEFAULT '' NOT NULL,
	"utr_number" text DEFAULT '' NOT NULL,
	"gateway" text DEFAULT 'razorpay' NOT NULL,
	"arn" text DEFAULT '' NOT NULL,
	"dispute_id" text DEFAULT '' NOT NULL,
	"reason_code" text DEFAULT '' NOT NULL,
	"amount_paise" bigint DEFAULT 0 NOT NULL,
	"representment_deadline" text NOT NULL,
	"evidence_ref" text,
	"case_status" text DEFAULT 'OPEN' NOT NULL,
	"assigned_to" text,
	"notes" text DEFAULT '' NOT NULL,
	"created_by" text DEFAULT 'system' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "chargeback_cases_case_code_unique" UNIQUE("case_code")
);
--> statement-breakpoint
CREATE TABLE "erp_config" (
	"id" serial PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"legal_entity_name" text DEFAULT 'ReconOps FinTech India Pvt Ltd' NOT NULL,
	"merchant_gstin" text DEFAULT '27AABCR1234F1Z5' NOT NULL,
	"gateway_gstins_json" jsonb NOT NULL,
	"ledger_map_json" jsonb NOT NULL,
	"updated_by" text DEFAULT 'system' NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "erp_config_key_unique" UNIQUE("key")
);
--> statement-breakpoint
CREATE TABLE "exception_comments" (
	"id" serial PRIMARY KEY NOT NULL,
	"exception_id" integer NOT NULL,
	"batch_id" integer NOT NULL,
	"order_id" text NOT NULL,
	"author_uid" text NOT NULL,
	"author_email" text NOT NULL,
	"author_role" text NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gateway_mappings" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"gateway_type" text NOT NULL,
	"source_kind" text NOT NULL,
	"column_map_json" jsonb NOT NULL,
	"created_by" text DEFAULT 'system' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "gateway_mappings_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "gateway_settlements" (
	"id" serial PRIMARY KEY NOT NULL,
	"settlement_id" text NOT NULL,
	"order_id" text NOT NULL,
	"utr_number" text DEFAULT '' NOT NULL,
	"gateway" text DEFAULT 'razorpay' NOT NULL,
	"payment_rail" text NOT NULL,
	"card_network" text DEFAULT 'standard' NOT NULL,
	"entry_type" text DEFAULT 'SALE' NOT NULL,
	"gross_amount_paise" bigint DEFAULT 0 NOT NULL,
	"refund_amount_paise" bigint DEFAULT 0 NOT NULL,
	"mdr_fee_paise" bigint DEFAULT 0 NOT NULL,
	"gst_on_mdr_paise" bigint DEFAULT 0 NOT NULL,
	"tds_paise" bigint DEFAULT 0 NOT NULL,
	"reserve_paise" bigint DEFAULT 0 NOT NULL,
	"adjustment_paise" bigint DEFAULT 0 NOT NULL,
	"net_settled_paise" bigint DEFAULT 0 NOT NULL,
	"settlement_date" text NOT NULL,
	"gateway_status" text DEFAULT 'SETTLED' NOT NULL,
	"notes" text,
	"clearing_status" text DEFAULT 'GATEWAY_SETTLED_PENDING_BANK' NOT NULL,
	"last_batch_id" integer,
	"ingested_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "gateway_settlements_settlement_id_unique" UNIQUE("settlement_id")
);
--> statement-breakpoint
CREATE TABLE "ingestion_jobs" (
	"id" serial PRIMARY KEY NOT NULL,
	"job_code" text NOT NULL,
	"source_kind" text NOT NULL,
	"gateway" text DEFAULT 'custom' NOT NULL,
	"format" text DEFAULT 'csv' NOT NULL,
	"filename" text NOT NULL,
	"status" text DEFAULT 'QUEUED' NOT NULL,
	"total_rows" integer DEFAULT 0 NOT NULL,
	"inserted_rows" integer DEFAULT 0 NOT NULL,
	"skipped_rows" integer DEFAULT 0 NOT NULL,
	"error_count" integer DEFAULT 0 NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"created_by" text DEFAULT 'system' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"completed_at" timestamp,
	CONSTRAINT "ingestion_jobs_job_code_unique" UNIQUE("job_code")
);
--> statement-breakpoint
CREATE TABLE "invited_users" (
	"id" serial PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"role" text DEFAULT 'analyst' NOT NULL,
	"invited_by" text DEFAULT 'system' NOT NULL,
	"revoked_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "invited_users_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "matched_ledger" (
	"id" serial PRIMARY KEY NOT NULL,
	"batch_id" integer NOT NULL,
	"order_id" text NOT NULL,
	"merchant_txn_id" text NOT NULL,
	"settlement_id" text NOT NULL,
	"utr_number" text NOT NULL,
	"gateway" text NOT NULL,
	"payment_rail" text NOT NULL,
	"card_network" text DEFAULT 'standard' NOT NULL,
	"applied_mdr_bps" integer DEFAULT 0 NOT NULL,
	"gross_amount_paise" bigint DEFAULT 0 NOT NULL,
	"refund_amount_paise" bigint DEFAULT 0 NOT NULL,
	"expected_mdr_paise" bigint DEFAULT 0 NOT NULL,
	"expected_gst_paise" bigint DEFAULT 0 NOT NULL,
	"actual_mdr_paise" bigint DEFAULT 0 NOT NULL,
	"actual_gst_paise" bigint DEFAULT 0 NOT NULL,
	"expected_net_paise" bigint DEFAULT 0 NOT NULL,
	"actual_net_settled_paise" bigint DEFAULT 0 NOT NULL,
	"variance_paise" bigint DEFAULT 0 NOT NULL,
	"bank_txn_id" text NOT NULL,
	"bank_value_date" text NOT NULL,
	"bank_utr_credit_paise" bigint DEFAULT 0 NOT NULL,
	"three_way_verified" boolean DEFAULT true NOT NULL,
	"txn_timestamp" text NOT NULL,
	"settlement_date" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mdr_rules" (
	"id" serial PRIMARY KEY NOT NULL,
	"gateway" text DEFAULT 'all' NOT NULL,
	"rail" text NOT NULL,
	"card_network" text DEFAULT 'standard' NOT NULL,
	"min_amount_paise" bigint DEFAULT 0 NOT NULL,
	"max_amount_paise" bigint,
	"mdr_bps" integer DEFAULT 0 NOT NULL,
	"flat_fee_paise" integer DEFAULT 0 NOT NULL,
	"fee_mode" text DEFAULT 'bps' NOT NULL,
	"fee_bearer" text DEFAULT 'MERCHANT' NOT NULL,
	"effective_from" text DEFAULT '2024-01-01' NOT NULL,
	"effective_to" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_by" text DEFAULT 'system' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "merchant_orders" (
	"id" serial PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"merchant_txn_id" text NOT NULL,
	"gateway" text DEFAULT 'razorpay' NOT NULL,
	"payment_rail" text NOT NULL,
	"card_network" text DEFAULT 'standard' NOT NULL,
	"gross_amount_paise" bigint DEFAULT 0 NOT NULL,
	"refund_amount_paise" bigint DEFAULT 0 NOT NULL,
	"expected_net_paise" bigint DEFAULT 0 NOT NULL,
	"txn_timestamp" text NOT NULL,
	"order_status" text DEFAULT 'CAPTURED' NOT NULL,
	"clearing_status" text DEFAULT 'CAPTURED_UNSETTLED' NOT NULL,
	"duplicate_count" integer DEFAULT 1 NOT NULL,
	"last_batch_id" integer,
	"ingested_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "merchant_orders_order_id_unique" UNIQUE("order_id")
);
--> statement-breakpoint
CREATE TABLE "policy_settings" (
	"id" serial PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"gst_rate_bps" integer DEFAULT 1800 NOT NULL,
	"tolerance_paise" integer DEFAULT 5 NOT NULL,
	"sla_cutoff_hours" integer DEFAULT 24 NOT NULL,
	"writeoff_threshold_paise" integer DEFAULT 500000 NOT NULL,
	"tds_rate_bps" integer DEFAULT 10 NOT NULL,
	"reserve_cap_bps" integer DEFAULT 200 NOT NULL,
	"bank_settlement_grace_days" integer DEFAULT 2 NOT NULL,
	"rules_updated_at" timestamp DEFAULT now() NOT NULL,
	"updated_by" text DEFAULT 'system' NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "policy_settings_key_unique" UNIQUE("key")
);
--> statement-breakpoint
CREATE TABLE "recon_batches" (
	"id" serial PRIMARY KEY NOT NULL,
	"batch_code" text NOT NULL,
	"label" text NOT NULL,
	"cutoff_iso" text NOT NULL,
	"summary_json" jsonb NOT NULL,
	"matched_count" integer DEFAULT 0 NOT NULL,
	"exception_count" integer DEFAULT 0 NOT NULL,
	"adjustment_count" integer DEFAULT 0 NOT NULL,
	"rules_version_at" timestamp DEFAULT now() NOT NULL,
	"created_by_uid" text DEFAULT 'system' NOT NULL,
	"created_by_email" text DEFAULT 'system' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "recon_batches_batch_code_unique" UNIQUE("batch_code")
);
--> statement-breakpoint
CREATE TABLE "recon_exceptions" (
	"id" serial PRIMARY KEY NOT NULL,
	"exception_key" text NOT NULL,
	"batch_id" integer NOT NULL,
	"order_id" text NOT NULL,
	"utr_numbers" text DEFAULT '' NOT NULL,
	"gateway" text DEFAULT 'razorpay' NOT NULL,
	"rail" text NOT NULL,
	"card_network" text DEFAULT 'standard' NOT NULL,
	"exception_type" text NOT NULL,
	"exposure_side" text DEFAULT 'RECEIVABLE_AT_RISK' NOT NULL,
	"variance_paise" bigint DEFAULT 0 NOT NULL,
	"exposure_paise" bigint DEFAULT 0 NOT NULL,
	"pending_timing_paise" bigint DEFAULT 0 NOT NULL,
	"workflow_status" text DEFAULT 'Open' NOT NULL,
	"assigned_to" text,
	"linked_bank_utr" text,
	"sla_severity" text DEFAULT 'P2' NOT NULL,
	"sla_hours" integer DEFAULT 24 NOT NULL,
	"sla_deadline_at" timestamp NOT NULL,
	"detected_at" timestamp DEFAULT now() NOT NULL,
	"auto_closed_by_batch_id" integer,
	"diff_json" jsonb NOT NULL,
	"triage_json" jsonb,
	"resolution_note" text,
	"updated_by" text DEFAULT 'system' NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "settlement_adjustments" (
	"id" serial PRIMARY KEY NOT NULL,
	"batch_id" integer NOT NULL,
	"adjustment_key" text NOT NULL,
	"settlement_id" text NOT NULL,
	"order_id" text NOT NULL,
	"utr_number" text DEFAULT '' NOT NULL,
	"gateway" text NOT NULL,
	"adjustment_type" text NOT NULL,
	"amount_paise" bigint DEFAULT 0 NOT NULL,
	"gst_paise" bigint DEFAULT 0 NOT NULL,
	"settlement_date" text NOT NULL,
	"bank_confirmed" boolean DEFAULT false NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" serial PRIMARY KEY NOT NULL,
	"uid" text NOT NULL,
	"email" text NOT NULL,
	"display_name" text DEFAULT '' NOT NULL,
	"role" text DEFAULT 'analyst' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "users_uid_unique" UNIQUE("uid")
);
--> statement-breakpoint
CREATE TABLE "writeoff_approvals" (
	"id" serial PRIMARY KEY NOT NULL,
	"exception_id" integer NOT NULL,
	"batch_id" integer NOT NULL,
	"order_id" text NOT NULL,
	"request_type" text DEFAULT 'WRITEOFF' NOT NULL,
	"target_status" text DEFAULT 'Written Off' NOT NULL,
	"exposure_paise" bigint NOT NULL,
	"requested_by_uid" text NOT NULL,
	"requested_by_email" text NOT NULL,
	"request_note" text NOT NULL,
	"status" text DEFAULT 'Pending' NOT NULL,
	"reviewed_by_uid" text,
	"reviewed_by_email" text,
	"review_note" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"reviewed_at" timestamp
);
--> statement-breakpoint
ALTER TABLE "exception_comments" ADD CONSTRAINT "exception_comments_exception_id_recon_exceptions_id_fk" FOREIGN KEY ("exception_id") REFERENCES "public"."recon_exceptions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exception_comments" ADD CONSTRAINT "exception_comments_batch_id_recon_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."recon_batches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "matched_ledger" ADD CONSTRAINT "matched_ledger_batch_id_recon_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."recon_batches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recon_exceptions" ADD CONSTRAINT "recon_exceptions_batch_id_recon_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."recon_batches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_adjustments" ADD CONSTRAINT "settlement_adjustments_batch_id_recon_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."recon_batches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "writeoff_approvals" ADD CONSTRAINT "writeoff_approvals_exception_id_recon_exceptions_id_fk" FOREIGN KEY ("exception_id") REFERENCES "public"."recon_exceptions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "writeoff_approvals" ADD CONSTRAINT "writeoff_approvals_batch_id_recon_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."recon_batches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_logs_created_idx" ON "audit_logs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "audit_logs_actor_idx" ON "audit_logs" USING btree ("actor_email");--> statement-breakpoint
CREATE INDEX "bank_statements_utr_idx" ON "bank_statements" USING btree ("utr_number");--> statement-breakpoint
CREATE INDEX "bank_statements_date_idx" ON "bank_statements" USING btree ("value_date");--> statement-breakpoint
CREATE INDEX "chargeback_cases_order_idx" ON "chargeback_cases" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "chargeback_cases_status_idx" ON "chargeback_cases" USING btree ("case_status");--> statement-breakpoint
CREATE INDEX "exc_comments_exc_idx" ON "exception_comments" USING btree ("exception_id");--> statement-breakpoint
CREATE INDEX "gw_settlements_order_idx" ON "gateway_settlements" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "gw_settlements_utr_idx" ON "gateway_settlements" USING btree ("utr_number");--> statement-breakpoint
CREATE INDEX "gw_settlements_gw_type_idx" ON "gateway_settlements" USING btree ("gateway","entry_type");--> statement-breakpoint
CREATE INDEX "gw_settlements_clearing_idx" ON "gateway_settlements" USING btree ("clearing_status");--> statement-breakpoint
CREATE INDEX "ingestion_jobs_created_idx" ON "ingestion_jobs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "invited_users_email_idx" ON "invited_users" USING btree ("email");--> statement-breakpoint
CREATE INDEX "matched_ledger_batch_idx" ON "matched_ledger" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "matched_ledger_order_idx" ON "matched_ledger" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "matched_ledger_utr_idx" ON "matched_ledger" USING btree ("utr_number");--> statement-breakpoint
CREATE INDEX "matched_ledger_gw_rail_idx" ON "matched_ledger" USING btree ("gateway","payment_rail");--> statement-breakpoint
CREATE INDEX "mdr_rules_rail_gw_idx" ON "mdr_rules" USING btree ("rail","gateway","card_network");--> statement-breakpoint
CREATE INDEX "merchant_orders_clearing_idx" ON "merchant_orders" USING btree ("clearing_status");--> statement-breakpoint
CREATE INDEX "merchant_orders_txn_idx" ON "merchant_orders" USING btree ("merchant_txn_id");--> statement-breakpoint
CREATE INDEX "merchant_orders_gateway_idx" ON "merchant_orders" USING btree ("gateway");--> statement-breakpoint
CREATE INDEX "merchant_orders_batch_idx" ON "merchant_orders" USING btree ("last_batch_id");--> statement-breakpoint
CREATE INDEX "recon_batches_created_at_idx" ON "recon_batches" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "recon_exc_batch_idx" ON "recon_exceptions" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "recon_exc_order_idx" ON "recon_exceptions" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "recon_exc_status_sev_idx" ON "recon_exceptions" USING btree ("workflow_status","sla_severity");--> statement-breakpoint
CREATE INDEX "recon_exc_sla_idx" ON "recon_exceptions" USING btree ("sla_deadline_at");--> statement-breakpoint
CREATE INDEX "recon_exc_assigned_idx" ON "recon_exceptions" USING btree ("assigned_to");--> statement-breakpoint
CREATE INDEX "settlement_adj_batch_idx" ON "settlement_adjustments" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "settlement_adj_utr_idx" ON "settlement_adjustments" USING btree ("utr_number");--> statement-breakpoint
CREATE INDEX "settlement_adj_type_idx" ON "settlement_adjustments" USING btree ("adjustment_type");--> statement-breakpoint
CREATE INDEX "users_email_idx" ON "users" USING btree ("email");--> statement-breakpoint
CREATE INDEX "writeoff_approvals_status_idx" ON "writeoff_approvals" USING btree ("status");