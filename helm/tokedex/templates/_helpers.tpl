{{- define "tokedex.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride -}}
{{- else -}}
{{- $name := .Release.Name -}}
{{- if not (contains .Chart.Name $name) -}}
{{- $name = printf "%s-%s" $name .Chart.Name -}}
{{- end -}}
{{- $safeName := replace "." "-" $name -}}
{{- if not (regexMatch "^[a-z]" $safeName) -}}
{{- $safeName = printf "%s-%s" .Chart.Name $safeName -}}
{{- end -}}
{{- if or (ne $safeName $name) (gt (len $safeName) 40) -}}
{{- printf "%s-%s" ($safeName | trunc 31 | trimSuffix "-") ($name | sha256sum | trunc 8) -}}
{{- else -}}
{{- $safeName -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "tokedex.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name | quote }}
app.kubernetes.io/instance: {{ .Release.Name | quote }}
{{- end -}}

{{- define "tokedex.labels" -}}
{{ include "tokedex.selectorLabels" . }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "tokedex.gatewaySelector" -}}
{{ include "tokedex.selectorLabels" . }}
app.kubernetes.io/component: gateway
{{- end -}}

{{- define "tokedex.image" -}}
{{- if .digest -}}
{{- printf "%s@%s" .repository .digest -}}
{{- else -}}
{{- printf "%s:%s" .repository .tag -}}
{{- end -}}
{{- end -}}

{{- define "tokedex.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "tokedex.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "tokedex.stateClaim" -}}
{{- default (printf "%s-data" (include "tokedex.fullname" .)) .Values.persistence.existingClaim -}}
{{- end -}}

{{- define "tokedex.secretEnv" -}}
- name: {{ .env }}
  valueFrom:
    secretKeyRef:
      name: {{ .name | quote }}
      key: {{ .key | quote }}
      {{- if .optional }}
      optional: true
      {{- end }}
{{- end -}}

{{- define "tokedex.gatewayEnv" -}}
{{- $name := include "tokedex.fullname" . -}}
{{- $root := .Values.secrets.existingSecret -}}
{{- $postgres := .Values.postgresql -}}
{{- $redis := .Values.redis -}}
- name: PRODUCTION
  value: "true"
{{- $saveMasterKey := dig "saveMasterKey" false .Values.secrets }}
{{ include "tokedex.secretEnv" (dict "env" "TOKEDEX_MASTER_KEY" "name" $root "key" "TOKEDEX_MASTER_KEY" "optional" true) }}
- name: TOKEDEX_MASTER_KEY_SAVE
  value: {{ ternary "on" "off" $saveMasterKey | quote }}
{{ include "tokedex.secretEnv" (dict "env" "TOKEDEX_PASSWORD_PEPPER" "name" $root "key" "TOKEDEX_PASSWORD_PEPPER" "optional" (eq $postgres.mode "disabled")) }}
{{- range list "AZURE_API_KEY" "AZURE_RESOURCE_NAME" }}
{{ include "tokedex.secretEnv" (dict "env" . "name" $root "key" . "optional" true) }}
{{- end }}
- name: TOKEDEX_REPLICA_ID
  valueFrom:
    fieldRef:
      fieldPath: metadata.name
{{- /* Releases that set POD_NAMESPACE in extraEnv before the chart did keep theirs. */ -}}
{{- $podNamespace := true }}
{{- range .Values.extraEnv }}
{{- if eq .name "POD_NAMESPACE" }}
{{- $podNamespace = false }}
{{- end }}
{{- end }}
{{- if $podNamespace }}
- name: POD_NAMESPACE
  valueFrom:
    fieldRef:
      fieldPath: metadata.namespace
{{- end }}
- name: TOKEDEX_KEK_CUSTODY
  value: {{ .Values.custody.mode | quote }}
{{- if eq .Values.custody.mode "file" }}
- name: TOKEDEX_KEK_DIR
  value: /home/node/.tokedex/kek
{{- else }}
- name: TOKEDEX_KEK_KMS_KEY_ID
  value: {{ .Values.custody.kmsKeyId | quote }}
{{- end }}
{{- with .Values.publicUrl }}
- name: TOKEDEX_PUBLIC_URL
  value: {{ . | quote }}
{{- end }}
{{- with .Values.releaseIdentity.environment }}
- name: TOKEDEX_ENVIRONMENT
  value: {{ . | quote }}
{{- end }}
{{- with .Values.releaseIdentity.commitSha }}
- name: TOKEDEX_COMMIT_SHA
  value: {{ . | quote }}
{{- end }}
{{- if not (dig "enabled" true (.Values.updateCheck | default dict)) }}
- name: TOKEDEX_UPDATE_CHECK
  value: "off"
{{- end }}
{{- $catalogue := .Values.catalogue | default dict }}
- name: TOKEDEX_CATALOGUE_UPGRADE
  value: {{ dig "upgrade" "auto" $catalogue | quote }}
{{- with dig "acknowledge" "" $catalogue }}
- name: TOKEDEX_CATALOGUE_ACKNOWLEDGE
  value: {{ . | quote }}
{{- end }}
{{- if ne $postgres.mode "disabled" }}
{{- range list "TOKEDEX_FINGERPRINT_KEY" "TOKEDEX_VERIFIER_ROOT" }}
{{ include "tokedex.secretEnv" (dict "env" . "name" $root "key" .) }}
{{- end }}
- name: TOKEDEX_DATABASE_MIGRATE
  value: {{ $postgres.migrationMode | quote }}
{{- if eq $postgres.mode "bundled" }}
{{ include "tokedex.secretEnv" (dict "env" "TOKEDEX_BUNDLED_POSTGRES_PASSWORD" "name" $postgres.bundled.secretName "key" "password") }}
- name: TOKEDEX_DATABASE_URL
  value: {{ printf "postgresql://tokedex:%s@%s-postgresql:5432/tokedex" "$(TOKEDEX_BUNDLED_POSTGRES_PASSWORD)" $name | quote }}
{{- else }}
{{ include "tokedex.secretEnv" (dict "env" "TOKEDEX_DATABASE_URL" "name" $postgres.external.secretName "key" $postgres.external.secretKey) }}
{{- end }}
{{- end }}
{{- if eq $redis.mode "bundled" }}
{{ include "tokedex.secretEnv" (dict "env" "TOKEDEX_BUNDLED_REDIS_PASSWORD" "name" $redis.bundled.secretName "key" "password") }}
- name: TOKEDEX_REDIS_URL
  value: {{ printf "redis://:%s@%s-redis:6379" "$(TOKEDEX_BUNDLED_REDIS_PASSWORD)" $name | quote }}
{{- else if eq $redis.mode "external" }}
{{ include "tokedex.secretEnv" (dict "env" "TOKEDEX_REDIS_URL" "name" $redis.external.secretName "key" $redis.external.secretKey) }}
{{- end }}
{{- with .Values.extraEnv }}
{{ toYaml . }}
{{- end }}
{{- end -}}

{{- define "tokedex.nodePlacement" -}}
{{- with .Values.nodeSelector }}
nodeSelector:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.tolerations }}
tolerations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}

{{- define "tokedex.gatewayPodSettings" -}}
serviceAccountName: {{ include "tokedex.serviceAccountName" . | quote }}
automountServiceAccountToken: {{ .Values.serviceAccount.automount }}
enableServiceLinks: false
terminationGracePeriodSeconds: {{ .Values.terminationGracePeriodSeconds }}
securityContext:
  runAsNonRoot: true
  runAsUser: 1000
  runAsGroup: 1000
  fsGroup: 1000
  fsGroupChangePolicy: OnRootMismatch
  seccompProfile:
    type: RuntimeDefault
{{- with .Values.imagePullSecrets }}
imagePullSecrets:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with include "tokedex.nodePlacement" . }}
{{- . | nindent 0 }}
{{- end }}
{{- with .Values.affinity }}
affinity:
  {{- toYaml . | nindent 2 }}
{{- end }}
volumes:
  - name: state
    persistentVolumeClaim:
      claimName: {{ include "tokedex.stateClaim" . | quote }}
  - name: tmp
    emptyDir: {}
  {{- with .Values.extraVolumes }}
  {{- toYaml . | nindent 2 }}
  {{- end }}
{{- end -}}

{{- define "tokedex.gatewayContainerSettings" -}}
image: {{ include "tokedex.image" .Values.image | quote }}
imagePullPolicy: {{ .Values.image.pullPolicy }}
securityContext:
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities:
    drop: ["ALL"]
env:
  {{- include "tokedex.gatewayEnv" . | nindent 2 }}
volumeMounts:
  - name: state
    mountPath: /home/node/.tokedex
  - name: tmp
    mountPath: /tmp
  {{- with .Values.extraVolumeMounts }}
  {{- toYaml . | nindent 2 }}
  {{- end }}
resources:
  {{- toYaml .Values.resources | nindent 2 }}
{{- end -}}

{{- /*
Why the pre-upgrade catalogue check does not run, or nothing when it does.
`helm install` renders it too: Helm keeps revision 1's hooks for a rollback to
it. On an upgrade, lookup sees what exists before it; every lookup here and in
the check reads a kind the release manages, so Helm needs no other permission.
*/ -}}
{{- define "tokedex.catalogueCheckSkipped" -}}
{{- if not (or .Values.autoscaling.enabled (gt (int .Values.replicaCount) 0)) -}}
no gateway starts
{{- else if eq .Values.persistence.accessMode "ReadWriteOncePod" -}}
a ReadWriteOncePod claim mounts only in the running gateway
{{- else if .Values.migrationJob.action -}}
the migration Job renders alone
{{- else if and .Release.IsUpgrade (eq .Values.postgresql.mode "bundled") (not (lookup "apps/v1" "StatefulSet" .Release.Namespace (printf "%s-postgresql" (include "tokedex.fullname" .)))) -}}
this upgrade adds bundled Postgres, which holds nothing yet
{{- end -}}
{{- end -}}
