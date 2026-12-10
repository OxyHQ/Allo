# DRAFT, NOT APPLIED. Realm R2 in its own AWS account (Oxy Vault R2, separate root and operators),
# eu-central-1. State in that account's own bucket: no Oxy production role can read or change it.

terraform {
  required_version = ">= 1.10.0"
  backend "s3" {
    bucket       = "REPLACE-allo-vault-r2-tf-state"
    key          = "allo-vault/r2.tfstate"
    region       = "eu-central-1"
    profile      = "allo-vault-r2"
    encrypt      = true
    use_lockfile = true
  }
}

provider "aws" {
  region  = "eu-central-1"
  profile = "allo-vault-r2"
  default_tags {
    tags = { Project = "allo-vault", ManagedBy = "terraform" }
  }
}

module "realm" {
  source             = "../../modules/nitro-realm"
  realm_name         = "r2"
  region             = "eu-central-1"
  availability_zones = ["eu-central-1a", "eu-central-1b", "eu-central-1c"]
  host_ami_id        = "REPLACE-al2023-ami-eu-central-1"

  enclave_image_bucket_name = "REPLACE-allo-vault-r2-images"
  enclave_image_bucket_arn  = "arn:aws:s3:::REPLACE-allo-vault-r2-images"
  enclave_image_key         = "realm/REPLACE-release.eif"
  enclave_pcr0              = "REPLACE-published-pcr0"
  enclave_pcr8              = "REPLACE-published-pcr8"
}

output "address" {
  value = module.realm.address
}
