# DRAFT, NOT APPLIED. Realm R1 in its own AWS account (Oxy Vault R1, separate root and operators),
# eu-west-1. State in that account's own bucket: no Oxy production role can read or change it.

terraform {
  required_version = ">= 1.10.0"
  backend "s3" {
    bucket       = "REPLACE-allo-vault-r1-tf-state"
    key          = "allo-vault/r1.tfstate"
    region       = "eu-west-1"
    profile      = "allo-vault-r1"
    encrypt      = true
    use_lockfile = true
  }
}

provider "aws" {
  region  = "eu-west-1"
  profile = "allo-vault-r1"
  default_tags {
    tags = { Project = "allo-vault", ManagedBy = "terraform" }
  }
}

module "realm" {
  source             = "../../modules/nitro-realm"
  realm_name         = "r1"
  region             = "eu-west-1"
  availability_zones = ["eu-west-1a", "eu-west-1b", "eu-west-1c"]
  host_ami_id        = "REPLACE-al2023-ami-eu-west-1"

  enclave_image_bucket_name = "REPLACE-allo-vault-r1-images"
  enclave_image_bucket_arn  = "arn:aws:s3:::REPLACE-allo-vault-r1-images"
  enclave_image_key         = "realm/REPLACE-release.eif"
  enclave_pcr0              = "REPLACE-published-pcr0"
  enclave_pcr8              = "REPLACE-published-pcr8"
}

output "address" {
  value = module.realm.address
}
