-- The resolver learns service account tokens (/api/v1, "gustwork_svc_..."). Same function as in
-- 0022_sso_domains_scim, one kind added. The previous release never asks for it.
CREATE OR REPLACE FUNCTION gustwork_resolve(kind text, key text) RETURNS TABLE (organization_id uuid, row_id text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path FROM CURRENT
  AS $$
#variable_conflict use_column
BEGIN
  CASE kind
    WHEN 'slug' THEN RETURN QUERY SELECT o.id, o.id::text FROM organizations o WHERE o.slug = key;
    WHEN 'sole' THEN RETURN QUERY SELECT o.id, o.id::text FROM organizations o WHERE (SELECT count(*) FROM organizations) = 1;
    WHEN 'invite_link' THEN RETURN QUERY SELECT o.id, o.id::text FROM organizations o WHERE o.invite_link_token = key;
    WHEN 'auth_session' THEN RETURN QUERY SELECT r.organization_id, r.id::text FROM auth_sessions r WHERE r.token_hash = key;
    WHEN 'api_token' THEN RETURN QUERY SELECT r.organization_id, r.id::text FROM api_tokens r WHERE r.token_hash = key;
    WHEN 'service_token' THEN RETURN QUERY SELECT r.organization_id, r.id::text FROM service_account_tokens r WHERE r.token_hash = key;
    WHEN 'scim_token' THEN RETURN QUERY SELECT r.organization_id, r.id::text FROM scim_tokens r WHERE r.token_hash = key AND r.revoked_at IS NULL;
    WHEN 'device_code' THEN RETURN QUERY SELECT r.organization_id, r.id::text FROM device_codes r WHERE r.device_code_hash = key;
    WHEN 'user_code' THEN RETURN QUERY SELECT r.organization_id, r.id::text FROM device_codes r WHERE r.user_code = key;
    WHEN 'sign_in_link' THEN RETURN QUERY SELECT r.organization_id, r.id::text FROM sign_in_links r WHERE r.token_hash = key;
    WHEN 'invitation' THEN RETURN QUERY SELECT r.organization_id, r.id::text FROM invitations r WHERE r.token_hash = key;
    WHEN 'sandbox_session' THEN RETURN QUERY SELECT r.organization_id, r.id::text FROM sandbox_sessions r WHERE r.token_hash = key;
    WHEN 'run' THEN RETURN QUERY SELECT r.organization_id, r.id::text FROM runs r WHERE r.id::text = key;
    ELSE RAISE EXCEPTION 'gustwork_resolve: unknown kind %', kind;
  END CASE;
END $$;
