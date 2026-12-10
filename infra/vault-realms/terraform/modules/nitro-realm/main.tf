# DRAFT, NOT APPLIED (ADR 0003, 3.3 and its phase-0 decision log). One PIN-vault realm in AWS Nitro
# Enclaves: the realm process runs only inside the enclave; the parent instance forwards encrypted
# bytes (vsock <-> TCP) and never holds a key, a share or a PIN-derived value.
#
# Nothing here exists. Applying it needs the owner's approval, a separate AWS account per realm
# (Organizations, its own root and operators) and oxy-infra's runbook; the module then moves to
# oxy-infra. See docs/platform/vault-realms.md for the design and the list of what the owner creates.

terraform {
  required_version = ">= 1.10.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.70"
    }
  }
}

locals {
  name = "allo-vault-${var.realm_name}"
  tags = {
    Project   = "allo-vault"
    Realm     = var.realm_name
    ManagedBy = "terraform"
  }
}

data "aws_caller_identity" "this" {}

# ---- Network: private subnets for the enclave hosts, one NLB in front (TCP passthrough: TLS and
# Noise end inside the enclave, so the load balancer and the host see ciphertext only). ----

resource "aws_vpc" "realm" {
  cidr_block           = var.vpc_cidr
  enable_dns_hostnames = true
  tags                 = merge(local.tags, { Name = local.name })
}

resource "aws_subnet" "private" {
  for_each          = { for i, az in var.availability_zones : az => i }
  vpc_id            = aws_vpc.realm.id
  availability_zone = each.key
  cidr_block        = cidrsubnet(var.vpc_cidr, 4, each.value)
  tags              = merge(local.tags, { Name = "${local.name}-private-${each.key}" })
}

resource "aws_subnet" "public" {
  for_each                = { for i, az in var.availability_zones : az => i }
  vpc_id                  = aws_vpc.realm.id
  availability_zone       = each.key
  cidr_block              = cidrsubnet(var.vpc_cidr, 4, each.value + 8)
  map_public_ip_on_launch = false
  tags                    = merge(local.tags, { Name = "${local.name}-public-${each.key}" })
}

resource "aws_internet_gateway" "realm" {
  vpc_id = aws_vpc.realm.id
  tags   = local.tags
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.realm.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.realm.id
  }
  tags = local.tags
}

resource "aws_route_table_association" "public" {
  for_each       = aws_subnet.public
  subnet_id      = each.value.id
  route_table_id = aws_route_table.public.id
}

# The hosts reach KMS and DynamoDB through VPC endpoints only: no NAT, no internet egress.
resource "aws_vpc_endpoint" "kms" {
  vpc_id              = aws_vpc.realm.id
  service_name        = "com.amazonaws.${var.region}.kms"
  vpc_endpoint_type   = "Interface"
  subnet_ids          = [for s in aws_subnet.private : s.id]
  private_dns_enabled = true
  security_group_ids  = [aws_security_group.endpoints.id]
  tags                = local.tags
}

resource "aws_vpc_endpoint" "dynamodb" {
  vpc_id            = aws_vpc.realm.id
  service_name      = "com.amazonaws.${var.region}.dynamodb"
  vpc_endpoint_type = "Gateway"
  tags              = local.tags
}

resource "aws_security_group" "endpoints" {
  name   = "${local.name}-endpoints"
  vpc_id = aws_vpc.realm.id
  ingress {
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = [var.vpc_cidr]
  }
  tags = local.tags
}

resource "aws_security_group" "hosts" {
  name   = "${local.name}-hosts"
  vpc_id = aws_vpc.realm.id
  ingress {
    description = "realm traffic from the NLB (TLS/Noise end in the enclave)"
    from_port   = 8443
    to_port     = 8443
    protocol    = "tcp"
    cidr_blocks = [var.vpc_cidr]
  }
  ingress {
    description = "the realm's peers (the quorum that holds the guess counters' roots)"
    from_port   = 9443
    to_port     = 9443
    protocol    = "tcp"
    self        = true
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = [var.vpc_cidr]
  }
  tags = local.tags
}

resource "aws_lb" "realm" {
  name               = local.name
  load_balancer_type = "network"
  internal           = false
  subnets            = [for s in aws_subnet.public : s.id]
  tags               = local.tags
}

resource "aws_lb_target_group" "realm" {
  name        = local.name
  port        = 8443
  protocol    = "TCP"
  vpc_id      = aws_vpc.realm.id
  target_type = "instance"
  health_check {
    protocol = "TCP"
    port     = "8443"
  }
  tags = local.tags
}

resource "aws_lb_listener" "realm" {
  load_balancer_arn = aws_lb.realm.arn
  port              = 443
  protocol          = "TCP"
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.realm.arn
  }
}

# ---- Sealed records: one row per (tenant, user) record, written only as ciphertext sealed by the
# enclave under the KMS key below, with a version for conditional writes. Rollback (an operator
# restoring an older row, which would reset a guess counter) is caught by the quorum's Merkle root,
# which lives only in the enclaves' memory (docs/platform/vault-realms.md, "Rollback"). ----

resource "aws_dynamodb_table" "records" {
  name         = "${local.name}-records"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "record_id"
  attribute {
    name = "record_id"
    type = "B"
  }
  point_in_time_recovery {
    # Off on purpose: a restore is a rollback. Durability comes from the quorum and the other realms.
    enabled = false
  }
  server_side_encryption {
    enabled = true
  }
  deletion_protection_enabled = true
  tags                        = local.tags
}

# ---- The sealing key: usable for Decrypt only by an enclave whose image measurement (PCR0) and
# signing certificate (PCR8) are the published release's. No human, role or host can decrypt. ----

resource "aws_kms_key" "seal" {
  description             = "${local.name}: seals realm records; decrypt only inside the attested enclave"
  key_usage               = "ENCRYPT_DECRYPT"
  deletion_window_in_days = 30
  enable_key_rotation     = true
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "AdministerWithoutUse"
        Effect    = "Allow"
        Principal = { AWS = "arn:aws:iam::${data.aws_caller_identity.this.account_id}:root" }
        Action = [
          "kms:Describe*", "kms:Get*", "kms:List*", "kms:Put*", "kms:Update*", "kms:Enable*",
          "kms:TagResource", "kms:UntagResource", "kms:ScheduleKeyDeletion", "kms:CancelKeyDeletion"
        ]
        Resource = "*"
      },
      {
        Sid       = "EncryptFromTheHost"
        Effect    = "Allow"
        Principal = { AWS = aws_iam_role.host.arn }
        Action    = ["kms:Encrypt", "kms:GenerateDataKey"]
        Resource  = "*"
      },
      {
        Sid       = "DecryptOnlyInTheAttestedEnclave"
        Effect    = "Allow"
        Principal = { AWS = aws_iam_role.host.arn }
        Action    = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource  = "*"
        Condition = {
          StringEqualsIgnoreCase = {
            "kms:RecipientAttestation:ImageSha384" = var.enclave_pcr0
            "kms:RecipientAttestation:PCR8"        = var.enclave_pcr8
          }
        }
      }
    ]
  })
  tags = local.tags
}

# ---- The enclave hosts: Nitro-capable instances in an ASG of `quorum_size`, one per AZ. ----

resource "aws_iam_role" "host" {
  name = "${local.name}-host"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "ec2.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
  tags = local.tags
}

resource "aws_iam_role_policy" "host" {
  name = "${local.name}-host"
  role = aws_iam_role.host.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:ConditionCheckItem"]
        Resource = aws_dynamodb_table.records.arn
      },
      {
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = "${var.enclave_image_bucket_arn}/${var.enclave_image_key}"
      }
    ]
  })
}

resource "aws_iam_instance_profile" "host" {
  name = "${local.name}-host"
  role = aws_iam_role.host.name
}

resource "aws_launch_template" "host" {
  name_prefix   = "${local.name}-"
  image_id      = var.host_ami_id
  instance_type = var.instance_type
  enclave_options {
    enabled = true
  }
  metadata_options {
    http_tokens = "required"
  }
  iam_instance_profile {
    arn = aws_iam_instance_profile.host.arn
  }
  vpc_security_group_ids = [aws_security_group.hosts.id]
  # The host pulls the signed enclave image (EIF) and starts it; it holds no secret. No SSH key and no
  # SSM agent: the host is replaced, never logged into.
  user_data = base64encode(templatefile("${path.module}/host-init.sh.tftpl", {
    image_bucket = var.enclave_image_bucket_name
    image_key    = var.enclave_image_key
    enclave_cpus = var.enclave_cpus
    enclave_mem  = var.enclave_memory_mib
  }))
  tag_specifications {
    resource_type = "instance"
    tags          = merge(local.tags, { Name = local.name })
  }
}

resource "aws_autoscaling_group" "hosts" {
  name                = local.name
  min_size            = var.quorum_size
  max_size            = var.quorum_size
  desired_capacity    = var.quorum_size
  vpc_zone_identifier = [for s in aws_subnet.private : s.id]
  target_group_arns   = [aws_lb_target_group.realm.arn]
  launch_template {
    id      = aws_launch_template.host.id
    version = "$Latest"
  }
  # One host at a time: the quorum keeps a majority through a replacement.
  instance_refresh {
    strategy = "Rolling"
    preferences {
      min_healthy_percentage = 66
    }
  }
}
