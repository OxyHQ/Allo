# DRAFT, NOT APPLIED. Inputs of one Nitro realm.

variable "realm_name" {
  description = "r1, r2: the realm's name in the client configuration"
  type        = string
}

variable "region" {
  type = string
}

variable "availability_zones" {
  description = "One host per zone; three zones for a quorum of three"
  type        = list(string)
}

variable "vpc_cidr" {
  type    = string
  default = "10.42.0.0/20"
}

variable "quorum_size" {
  description = "Enclaves that hold the realm's in-memory Merkle root together (odd; 3 tolerates one loss)"
  type        = number
  default     = 3
}

variable "instance_type" {
  description = "Nitro Enclaves capable, at least 4 vCPUs (2 go to the enclave)"
  type        = string
  default     = "c6a.xlarge"
}

variable "enclave_cpus" {
  type    = number
  default = 2
}

variable "enclave_memory_mib" {
  type    = number
  default = 2048
}

variable "host_ami_id" {
  description = "Amazon Linux 2023 with aws-nitro-enclaves-cli (pinned AMI id per region)"
  type        = string
}

variable "enclave_image_bucket_name" {
  type = string
}

variable "enclave_image_bucket_arn" {
  type = string
}

variable "enclave_image_key" {
  description = "The signed EIF of the release whose PCRs are below"
  type        = string
}

variable "enclave_pcr0" {
  description = "SHA-384 of the enclave image (PCR0) of the reproducible release build, published with it"
  type        = string
}

variable "enclave_pcr8" {
  description = "SHA-384 of the EIF signing certificate (PCR8)"
  type        = string
}
