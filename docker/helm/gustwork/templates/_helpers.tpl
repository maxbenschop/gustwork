{{- define "gustwork.labels" -}}
app.kubernetes.io/name: gustwork
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end }}

{{- define "gustwork.workerSelector" -}}
app.kubernetes.io/name: gustwork
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: worker
{{- end }}

{{- define "gustwork.webSelector" -}}
app.kubernetes.io/name: gustwork
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: web
{{- end }}

{{/* An image reference; the tag defaults to the chart's appVersion. */}}
{{- define "gustwork.image" -}}
{{- $repo := required (printf "%s.image.repository is required" .name) .image.repository -}}
{{- printf "%s:%s" $repo (.image.tag | default .root.Chart.AppVersion) -}}
{{- end }}

{{- define "gustwork.sandboxImage" -}}
{{- .Values.sandbox.image | default (printf "ghcr.io/maxbenschop/gustwork-sandbox:%s" .Chart.AppVersion) -}}
{{- end }}

{{- define "gustwork.postgresSelector" -}}
app.kubernetes.io/name: gustwork
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: postgresql
{{- end }}

{{/* Where people reach Gustwork, or nothing when no host is set. */}}
{{- define "gustwork.url" -}}
{{- if .Values.host }}{{ .Values.scheme }}://{{ .Values.host }}{{ end -}}
{{- end }}

{{- define "gustwork.routed" -}}
{{- if or .Values.ingress.enabled .Values.httpRoute.enabled }}true{{ end -}}
{{- end }}

{{/* How many workers there can be: each gets its own Services and terminal route. */}}
{{- define "gustwork.workerSlots" -}}
{{- if .Values.worker.autoscaling.enabled }}{{ max (int .Values.worker.autoscaling.maxReplicas) 1 }}{{ else }}{{ max (int .Values.worker.replicas) 1 }}{{ end -}}
{{- end }}

{{/* The terminal gateway's address as browsers see it; Kubernetes fills in $(POD_NAME). */}}
{{- define "gustwork.attachUrl" -}}
{{- if .Values.worker.attach.url -}}
{{ .Values.worker.attach.url }}
{{- else if .Values.host -}}
{{ eq .Values.scheme "https" | ternary "wss" "ws" }}://{{ .Values.host }}/_attach/$(POD_NAME)
{{- else -}}
ws://localhost:3200/_attach/$(POD_NAME)
{{- end -}}
{{- end }}

{{/*
The SSH address workers write on their runs. Only `host` names where the Ingress is, and the SSH
Services are not behind it, so the address is worker.attach.ssh.host or, for a ClusterIP Service,
the Service's own name inside the cluster. Kubernetes fills in $(POD_NAME).
*/}}
{{- define "gustwork.sshHost" -}}
{{- $ssh := .Values.worker.attach.ssh -}}
{{- if $ssh.host -}}
{{ $ssh.host }}
{{- else if eq $ssh.service.type "ClusterIP" -}}
$(POD_NAME)-ssh.{{ .Release.Namespace }}.svc
{{- else -}}
{{ fail (printf "worker.attach.ssh.service.type=%s needs worker.attach.ssh.host: the address people reach the workers' SSH Services at, which is not `host` (the Ingress). See docs/deploy-kubernetes.md, \"Terminals and SSH\"." $ssh.service.type) }}
{{- end -}}
{{- end }}

{{/* DATABASE_URL from the bundled Postgres; otherwise it comes from existingSecret. */}}
{{- define "gustwork.databaseEnv" -}}
{{- if .Values.postgresql.enabled }}
- name: DATABASE_URL
  valueFrom:
    secretKeyRef: { name: {{ .Release.Name }}-postgresql, key: DATABASE_URL }
{{- end }}
{{- end }}

{{/*
Certificate authorities of your own (caBundle), next to the public ones: Node reads the file when a
process starts, for every TLS connection it makes, Postgres included.
*/}}
{{- define "gustwork.caEnv" -}}
{{- if .Values.caBundle.configMap }}
- name: NODE_EXTRA_CA_CERTS
  value: /etc/gustwork/ca/ca.crt
{{- end }}
{{- end }}

{{- define "gustwork.caMount" -}}
{{- if .Values.caBundle.configMap }}
- { name: ca, mountPath: /etc/gustwork/ca, readOnly: true }
{{- end }}
{{- end }}

{{- define "gustwork.caVolume" -}}
{{- if .Values.caBundle.configMap }}
- name: ca
  configMap:
    name: {{ .Values.caBundle.configMap }}
    items:
      - { key: {{ .Values.caBundle.key }}, path: ca.crt }
{{- end }}
{{- end }}

{{/* Pods run with a read-only root filesystem; this is their scratch space. */}}
{{- define "gustwork.tmpEnv" -}}
- name: HOME
  value: /tmp
- name: TMPDIR
  value: /tmp
{{- end }}

{{/* What `helm test` asks: the web Service, and each worker that is meant to run now. */}}
{{- define "gustwork.testTargets" -}}
{{- $targets := list -}}
{{- if .Values.web.enabled -}}
{{- $targets = append $targets (printf "http://%s-web:%d/api/health/ready" .Release.Name (int .Values.web.service.port)) -}}
{{- end -}}
{{- $workers := .Values.worker.autoscaling.enabled | ternary (max (int .Values.worker.autoscaling.minReplicas) 1) (int .Values.worker.replicas) -}}
{{- range $i := until (int $workers) -}}
{{- $targets = append $targets (printf "http://%s-worker-%d.%s-worker:9464/health/ready" $.Release.Name $i $.Release.Name) -}}
{{- end -}}
{{- join "," $targets -}}
{{- end }}

{{/* Runs the migrations with the worker image: the hook Job's container, and an init container with the bundled Postgres. */}}
{{- define "gustwork.migrateContainer" -}}
- name: migrate
  image: {{ include "gustwork.image" (dict "name" "worker" "image" .Values.worker.image "root" .) | quote }}
  imagePullPolicy: {{ .Values.worker.image.pullPolicy }}
  command: ["gustwork-migrate"]
  securityContext: {{- toYaml .Values.securityContext | nindent 4 }}
  envFrom:
    - secretRef:
        name: {{ .Values.existingSecret }}
  env:
    {{- include "gustwork.tmpEnv" . | nindent 4 }}
    {{- include "gustwork.caEnv" . | indent 4 }}
    {{- include "gustwork.databaseEnv" . | indent 4 }}
  {{- with .Values.migrate.resources }}
  resources: {{- toYaml . | nindent 4 }}
  {{- end }}
  volumeMounts:
    - { name: tmp, mountPath: /tmp }
    {{- include "gustwork.caMount" . | indent 4 }}
{{- end }}

{{/*
With the bundled Postgres, every web and worker Pod waits for the database and migrates before it
starts. Migrating takes a lock, so Pods that start together take turns and the later ones find nothing to do.
*/}}
{{- define "gustwork.bundledInit" -}}
{{- if .Values.postgresql.enabled }}
initContainers:
  - name: wait-for-postgres
    image: "{{ .Values.postgresql.image.repository }}:{{ .Values.postgresql.image.tag }}"
    imagePullPolicy: {{ .Values.postgresql.image.pullPolicy }}
    securityContext: {{- toYaml .Values.securityContext | nindent 6 }}
    command: [sh, -c, "until pg_isready -q -h {{ .Release.Name }}-postgresql -p 5432 -U gustwork -d gustwork; do sleep 2; done"]
  {{- if .Values.migrate.enabled }}
  {{- include "gustwork.migrateContainer" . | nindent 2 }}
  {{- end }}
{{- end }}
{{- end }}
