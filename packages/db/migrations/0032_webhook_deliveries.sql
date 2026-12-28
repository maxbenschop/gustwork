CREATE TABLE "webhook_deliveries" (
	"host" text NOT NULL,
	"delivery_id" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"handled_at" timestamp with time zone,
	CONSTRAINT "webhook_deliveries_host_delivery_id_pk" PRIMARY KEY("host","delivery_id")
);
--> statement-breakpoint
CREATE INDEX "webhook_deliveries_received" ON "webhook_deliveries" USING btree ("received_at");