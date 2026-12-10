# DRAFT, NOT APPLIED.

output "address" {
  description = "The realm's address for the client configuration (behind the owner's DNS name)"
  value       = aws_lb.realm.dns_name
}

output "records_table" {
  value = aws_dynamodb_table.records.name
}

output "seal_key_arn" {
  value = aws_kms_key.seal.arn
}
