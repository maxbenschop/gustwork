import Link from "next/link";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { denial } from "@/lib/auth";
import { listProviders, providerLabel } from "@/lib/identity";
import { PeopleTabs } from "../../PeopleTabs";

export const metadata = { title: "Sign-in" };

export default async function SignInPage() {
  const blocked = await denial("manage_members");
  if (blocked) return <NoAccess reason={blocked} />;
  const [rows, readOnly] = await Promise.all([listProviders(), denial("manage_sign_in")]);
  const settings = (
    <Link href="/admin/security" className="btn btn-md">
      Sign-in settings
    </Link>
  );
  return (
    <div className="page">
      <PageHeader
        title="People"
        description={readOnly ? "The owner maps single sign-on groups to teams and roles." : "How the groups of your single sign-on providers map to teams and roles."}
        actions={settings}
      />
      <PeopleTabs current="sign-in" />
      {rows.length === 0 ? (
        <div className="empty">
          <strong>No single sign-on providers yet</strong>
          <p>Add Okta, Entra ID or Google Workspace under Admin → Security, then map its groups to teams and roles here. See docs/sign-in.md.</p>
          {settings}
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Groups from</th>
                <th>Issuer</th>
                <th className="num">Mappings</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.id}>
                  <td>
                    <Link href={`/admin/people/sign-in/${p.id}`} className="cell">
                      {p.name}
                    </Link>
                  </td>
                  <td>{providerLabel(p)}</td>
                  <td className="muted">{p.issuer}</td>
                  <td className="num">{p.rules}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
