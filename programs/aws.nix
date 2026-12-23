{ lib, features, ... }:

lib.mkIf features.work {
  programs.awscli = {
    enable = true;
    settings = {
      "sso-session mechanical-orchard" = {
        sso_start_url = "https://d-90679901a7.awsapps.com/start/#";
        sso_region = "us-east-1";
        sso_registration_scopes = "sso:account:access";
      };
      "profile mo-platform-prod-logs" = {
        sso_session = "mechanical-orchard";
        sso_account_id = "552952090574";
        sso_role_name = "CloudsmithLogsReader";
        region = "us-west-2";
      };
    };
  };
}
